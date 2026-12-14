import { createHash, randomUUID } from 'node:crypto';

import { sql } from 'kysely';
import type { Transaction } from 'kysely';

import { failureDecision } from './order.js';
import type { DatabaseConnection } from './connection.js';
import type { JobRow } from './claim.js';
import type { Database } from '../schema.js';

/**
 * Retry, lease-reclaim and job-failure recording (P9.04, section 13):
 * a failed or expired try requeues the job with backoff, and the third
 * failure stops it and writes one grouped issue event (section 16) so
 * the engine loop sees repeated job failures as one issue.
 */

/** Finding code recorded on the issue a finally-failed job writes. */
export const JOB_FAILED_CODE = 'CR-E9601' as const;

/**
 * The outcome of reporting one job failure.
 */
export type FailJobResult =
  | {
      outcome: 'retry';
      jobId: string;
      attempts: number;
      retryDelaySeconds: number;
      notBefore: Date;
    }
  | { outcome: 'failed'; jobId: string; attempts: number; issueId: string }
  | { outcome: 'not-owned'; jobId: string };

/**
 * What one reclaim sweep did.
 */
export interface ReclaimResult {
  requeuedJobIds: string[];
  failedJobIds: string[];
}

/**
 * Normalises an issue message the way section 16 fingerprints do:
 * lowercased, with times, hashes, paths and numbers replaced by
 * placeholders, so the same failure from a different worker, at a
 * different time, in a different directory, or at a different size
 * groups into one issue.
 *
 * @param message - The raw failure text.
 * @returns The normalised text.
 */
function normaliseJobMessage(message: string): string {
  return (
    message
      .toLowerCase()
      // Times and hashes first, while their digits are still intact:
      // after the number pass both would be indistinguishable.
      .replace(
        /\b\d{4}-\d{2}-\d{2}(?:[t ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:z|[+-]\d{2}:?\d{2})?)?\b/gu,
        '<time>',
      )
      .replace(/\b\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\b/gu, '<time>')
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gu, '<hash>')
      .replace(/\b0x[0-9a-f]+\b/gu, '<hash>')
      .replace(/\b(?=[0-9a-z]*\d)(?=[0-9a-z]*[a-z])[0-9a-f]{16,}\b/gu, '<hash>')
      .replace(/\b(?=[0-9a-z]*\d)(?=[0-9a-z]*[a-z])[0-9a-z]{32,}\b/gu, '<hash>')
      // Paths next, before the number pass can fragment them: Windows
      // and UNC forms, then any slash-bearing token (absolute, `./`,
      // `../` or a relative path such as `footage/clip.mov`).
      .replace(/\b[a-z]:[\\/][^\s"'<>()[\]{}|,;]+/gu, '<path>')
      .replace(/\\\\[^\s"'<>()[\]{}|,;]+/gu, '<path>')
      .replace(/[^\s"'<>()[\]{}|,;]*\/[^\s"'<>()[\]{}|,;]+/gu, '<path>')
      .replace(/\d+(?:\.\d+)?/gu, '#')
      .replace(/\s+/gu, ' ')
      .trim()
  );
}

/**
 * Fingerprint of a finally-failed job, for grouping its issue events.
 * A job carries no node version or preset family, so the fingerprint
 * input is the code, the job kind and the normalised message;
 * `canonicalJSON` here is the sorted-keys JSON of those three fields.
 *
 * @param kind - The job kind, e.g. `transcribe`.
 * @param message - Why the job's last try failed.
 * @returns The SHA-256 hex fingerprint stored on `issues.fingerprint`.
 */
export function jobFailureFingerprint(kind: string, message: string): string {
  const canonical = JSON.stringify({
    code: JOB_FAILED_CODE,
    message: normaliseJobMessage(message),
    nodeKind: kind,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * Records a finally-failed job as an issue with one event, grouping
 * repeat failures of the same kind and message into the same issue
 * (count + 1, last_seen refreshed).
 *
 * @param trx - The transaction the failure update runs in.
 * @param job - The failed job row.
 * @param reason - Why the last try failed; becomes the event text.
 * @param attempts - The final attempts count.
 * @param now - When the job finally failed.
 * @returns The issue id the event belongs to.
 */
async function recordJobFailureIssue(
  trx: Transaction<Database>,
  job: JobRow,
  reason: string,
  attempts: number,
  now: Date,
): Promise<string> {
  const fingerprint = jobFailureFingerprint(job.kind, reason);
  const issue = await trx
    .insertInto('issues')
    .values({
      id: randomUUID(),
      fingerprint,
      title: `Job failed after 3 attempts: ${job.kind}`,
      code: JOB_FAILED_CODE,
      node_kind: job.kind,
      preset_family: null,
    })
    .onConflict((conflict) =>
      conflict
        .column('fingerprint')
        .doUpdateSet({ count: sql<number>`issues.count + 1`, last_seen: now }),
    )
    .returning(['id'])
    .executeTakeFirstOrThrow();
  await trx
    .insertInto('issue_events')
    .values({
      id: randomUUID(),
      issue_id: issue.id,
      source: 'run',
      kind: 'job-failed',
      edit_id: job.edit_id,
      run_id: null,
      frame: null,
      still_media: null,
      text: reason,
      data: JSON.stringify({
        attempts,
        code: JOB_FAILED_CODE,
        jobId: job.id,
        pool: job.pool,
      }),
    })
    .execute();
  return issue.id;
}

/**
 * Applies one failure (explicit or lease expiry) to a leased job the
 * caller already holds in its transaction: requeue with backoff while
 * retries remain, else fail the job and record its issue.
 *
 * @param trx - The transaction to update in.
 * @param job - The leased job row.
 * @param now - When the try failed.
 * @param reason - Why it failed.
 * @returns The retry or failed outcome.
 */
async function applyFailure(
  trx: Transaction<Database>,
  job: JobRow,
  now: Date,
  reason: string,
): Promise<Exclude<FailJobResult, { outcome: 'not-owned' }>> {
  const decision = failureDecision(job.attempts, now);
  if (decision.state === 'queued') {
    await trx
      .updateTable('jobs')
      .set({
        state: 'queued',
        attempts: decision.attempts,
        lease_owner: null,
        lease_expires_at: null,
        not_before: decision.notBefore,
      })
      .where('id', '=', job.id)
      .where('state', '=', 'leased')
      .execute();
    return {
      outcome: 'retry',
      jobId: job.id,
      attempts: decision.attempts,
      retryDelaySeconds: decision.retryDelaySeconds,
      notBefore: decision.notBefore,
    };
  }
  await trx
    .updateTable('jobs')
    .set({
      state: 'failed',
      attempts: decision.attempts,
      lease_owner: null,
      lease_expires_at: null,
    })
    .where('id', '=', job.id)
    .where('state', '=', 'leased')
    .execute();
  const issueId = await recordJobFailureIssue(trx, job, reason, decision.attempts, now);
  return { outcome: 'failed', jobId: job.id, attempts: decision.attempts, issueId };
}

/**
 * Reports the owning worker's failure of a leased job. The job is
 * requeued with backoff, or failed with an issue event on its third
 * failure. A caller that no longer owns the lease gets `not-owned`
 * (the job was reclaimed or cancelled under it) and must stop.
 *
 * @param database - The database connection.
 * @param jobId - The leased job.
 * @param owner - The claiming worker.
 * @param options - Clock and failure reason overrides.
 * @returns The retry, failed or not-owned outcome.
 */
export async function failJob(
  database: DatabaseConnection,
  jobId: string,
  owner: string,
  options: { now?: Date; reason?: string } = {},
): Promise<FailJobResult> {
  const now = options.now ?? new Date();
  return await database.transaction().execute(async (trx) => {
    // Lock the row for the rest of the transaction: a concurrent reclaim
    // sweep must not requeue or fail the same job between this read and
    // the outcome update below.
    const job = await trx
      .selectFrom('jobs')
      .selectAll()
      .where('id', '=', jobId)
      .forUpdate()
      .executeTakeFirst();
    if (job?.state !== 'leased' || job.lease_owner !== owner) {
      return { outcome: 'not-owned', jobId } satisfies FailJobResult;
    }
    const reason = options.reason ?? `job ${job.kind} failed`;
    return await applyFailure(trx, job, now, reason);
  });
}

/**
 * Returns every expired lease to the queue (one batch), applying the
 * same failure outcome as an explicit failure: attempts + 1, backoff,
 * and a grouped issue after the third failure. The scheduler runs this
 * before claiming so a dead worker's jobs become claimable again.
 *
 * @param database - The database connection.
 * @param options - Clock and batch size overrides.
 * @returns The requeued and finally-failed job ids.
 */
export async function reclaimExpiredLeases(
  database: DatabaseConnection,
  options: { now?: Date; batchSize?: number } = {},
): Promise<ReclaimResult> {
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? 1000;
  return await database.transaction().execute(async (trx) => {
    const expired = await trx
      .selectFrom('jobs')
      .selectAll()
      .where('state', '=', 'leased')
      .where('lease_expires_at', '<=', now)
      .orderBy('lease_expires_at', 'asc')
      .limit(batchSize)
      .forUpdate()
      .skipLocked()
      .execute();
    const result: ReclaimResult = { requeuedJobIds: [], failedJobIds: [] };
    for (const job of expired) {
      // Stable reason text, with no worker name: the reason is the
      // fingerprint input, so naming the owner would split one dead
      // worker's failure into one issue per worker (section 16).
      const reason = 'lease expired';
      const outcome = await applyFailure(trx, job, now, reason);
      if (outcome.outcome === 'retry') {
        result.requeuedJobIds.push(job.id);
      } else {
        result.failedJobIds.push(job.id);
      }
    }
    return result;
  });
}
