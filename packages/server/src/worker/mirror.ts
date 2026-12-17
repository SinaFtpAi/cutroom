import { createHash } from 'node:crypto';

import { canonicalJson } from '@cutwright/core';
import type { NodeStatus } from '@cutwright/core';
import type { DatabaseConnection } from '@cutwright/db';

/**
 * Run-state mirroring for worker jobs (P9.05): the server copy of the
 * section 8 run state in the `runs` and `run_nodes` tables (section
 * 11). The database implementation writes through the Kysely builder
 * in one transaction, so a mirrored run is either fully recorded or
 * not at all; tests substitute a recording port.
 */

/**
 * One node's outcome in a mirrored run, as an executor reports it.
 */
export interface WorkerNodeOutcome {
  /** Plan node id. */
  nodeId: string;
  /** Node kind, for the run_nodes kind column. */
  kind: string;
  /** Final lifecycle status (section 8 vocabulary). */
  status: NodeStatus;
  /** True when the node was reused instead of executed. */
  cacheHit?: boolean;
  /** Measured peak memory in megabytes, when the executor reports it. */
  peakMb?: number | null;
  /** ISO start time, when the executor recorded one. */
  startedAt?: string;
  /** ISO end time, when the executor recorded one. */
  endedAt?: string;
}

/**
 * One finished worker attempt to mirror: the run row plus every node
 * row, written together when the attempt settles (including aborted
 * and failed attempts, whose nodes carry their resume statuses).
 */
export interface RunMirrorRecord {
  /** Server run id, unique per worker attempt. */
  runId: string;
  /** Edit the run belongs to. */
  editId: string;
  /** Job that produced this attempt. */
  jobId: string;
  /** Edit version the job ran, when the payload names one. */
  editVersionId: string | null;
  /** SHA-256 hex of the plan, or of the job identity before a plan exists. */
  planHash: string;
  /** Attempt start. */
  startedAt: Date;
  /** Attempt settle time. */
  endedAt: Date;
  /** Node outcomes in plan order. */
  nodes: readonly WorkerNodeOutcome[];
}

/**
 * The port a worker mirrors settled attempts through.
 */
export interface RunMirrorPort {
  /**
   * Records one settled attempt.
   *
   * @param record - The run and its nodes.
   */
  recordRun(record: RunMirrorRecord): Promise<void>;
}

/**
 * Releaser for a leased job: returns it to `queued` without counting
 * an attempt. This is the clean SIGTERM path; a killed worker never
 * releases, so its job returns only through lease expiry instead.
 */
export type JobReleaser = (jobId: string, owner: string) => Promise<boolean>;

/**
 * Parses an ISO timestamp from a node outcome, falling back when the
 * executor recorded none.
 *
 * @param value - ISO text, when present.
 * @param fallback - Time to use instead.
 * @returns The timestamp to store.
 */
function nodeTimestamp(value: string | undefined, fallback: Date): Date {
  if (value === undefined) {
    return fallback;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? fallback : parsed;
}

/**
 * Creates the database-backed mirror: one transaction inserting the
 * `runs` row and every `run_nodes` row of the attempt.
 *
 * @param database - The server database connection.
 * @returns The mirror port.
 */
export function createDatabaseRunMirror(database: DatabaseConnection): RunMirrorPort {
  return {
    async recordRun(record: RunMirrorRecord): Promise<void> {
      await database.transaction().execute(async (trx) => {
        await trx
          .insertInto('runs')
          .values({
            id: record.runId,
            edit_id: record.editId,
            edit_version_id: record.editVersionId,
            job_id: record.jobId,
            plan_hash: record.planHash,
            started_at: record.startedAt,
            ended_at: record.endedAt,
          })
          .execute();
        for (const node of record.nodes) {
          await trx
            .insertInto('run_nodes')
            .values({
              run_id: record.runId,
              node_id: node.nodeId,
              kind: node.kind,
              status: node.status,
              cache_hit: node.cacheHit ?? false,
              started_at: nodeTimestamp(node.startedAt, record.startedAt),
              ended_at:
                node.status === 'done' || node.status === 'failed' || node.status === 'skipped'
                  ? nodeTimestamp(node.endedAt, record.endedAt)
                  : null,
              peak_mb: node.peakMb ?? null,
            })
            .execute();
        }
      });
    },
  };
}

/**
 * Creates the database-backed job releaser: only the lease owner may
 * release, and only while leased, so a worker that already lost its
 * lease cannot steal the job back from its new owner.
 *
 * @param database - The server database connection.
 * @returns The releaser.
 */
export function createDatabaseJobReleaser(database: DatabaseConnection): JobReleaser {
  return async (jobId: string, owner: string): Promise<boolean> => {
    const result = await database
      .updateTable('jobs')
      .set({ state: 'queued', lease_owner: null, lease_expires_at: null })
      .where('id', '=', jobId)
      .where('state', '=', 'leased')
      .where('lease_owner', '=', owner)
      .executeTakeFirst();
    return result.numUpdatedRows > 0n;
  };
}

/**
 * Fallback plan hash for attempts that settle before an executor can
 * name a real plan (invalid runs fail before this point; aborted
 * first tries may not have one): the SHA-256 of the canonical job
 * identity, so the `runs.plan_hash` format rule always holds and
 * identical jobs hash identically.
 *
 * @param input - Job kind, edit id and payload.
 * @returns The SHA-256 hex digest.
 */
export function fallbackPlanHash(input: {
  kind: string;
  editId: string;
  payload: Readonly<Record<string, unknown>>;
}): string {
  let canonical: string;
  try {
    canonical = canonicalJson(input);
  } catch {
    canonical = JSON.stringify(input);
  }
  return createHash('sha256').update(canonical).digest('hex');
}
