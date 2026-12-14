import { z } from 'zod';

import { ApiError } from '../api/client.js';
import type { FetchLike } from '../api/client.js';
import { ApiFindingSchema, CLIENT_FAILURE_CODE, CLIENT_FAILURE_KEYS } from '../api/findings.js';
import type { ApiFinding } from '../api/findings.js';
import { isAppLanguage, translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

import { JOB_POOLS } from './types.js';
import type { QueueJob } from './types.js';

/**
 * The typed queue API (task P10.11): the frozen jobs routes of
 * `plan/architecture.md` section 12 (`GET /api/jobs` with an
 * optional edit filter, `POST /api/jobs/:id/cancel` with an
 * optional reason), parsed at the boundary with zod.
 *
 * The envelope and failure handling mirror the station client
 * (`src/station/api.ts`) instead of extending the shell client:
 * the task's Files scope is this folder, and the shared envelope
 * helper can be reused here at integration time. The narrow
 * P9.04 job row (id, pool, kind, state, attempts) parses with
 * every queue-facing field defaulted to null, and a richer row
 * from a later server version passes its extra fields through;
 * unknown fields are stripped either way. Every failure is an
 * {@link ApiError} carrying findings, so no stack trace reaches
 * the caller.
 */

/**
 * The jobs calls the Queue page makes. One method per frozen
 * route; the page depends on this interface so tests can fake it.
 */
export interface QueueApi {
  listJobs(editId?: string): Promise<QueueJob[]>;
  cancelJob(jobId: string, reason?: string): Promise<QueueJob>;
}

/**
 * Options for {@link createQueueApiClient}.
 */
export interface QueueApiClientOptions {
  /** Origin of the server, or empty for same-origin (the served app). */
  baseUrl: string;
  /** Fetch to use; the browser `fetch` by default. */
  fetchFn?: FetchLike;
  /**
   * Language for the findings this client synthesises itself: a
   * fixed language or a getter for the current UI language, as in
   * the shell client. Default English.
   */
  language?: AppLanguage | (() => AppLanguage);
}

/**
 * Boundary schema for one raw job row, before defaults fill the
 * fields a narrow server row does not send.
 */
const QueueJobRowSchema = z.object({
  id: z.string().min(1),
  pool: z.enum(JOB_POOLS),
  kind: z.string().min(1),
  state: z.enum(['queued', 'leased', 'done', 'failed', 'cancelled']),
  attempts: z.number().int().nonnegative().optional(),
  projectId: z.string().min(1).nullable().optional(),
  projectName: z.string().min(1).nullable().optional(),
  editId: z.string().min(1).nullable().optional(),
  editTitle: z.string().min(1).nullable().optional(),
  priority: z.enum(['urgent', 'high', 'normal', 'low']).nullable().optional(),
  // The scheduler names the queue place `position` in queue rows
  // and `queuePosition` on station rows; both are accepted.
  position: z.number().int().positive().nullable().optional(),
  queuePosition: z.number().int().positive().nullable().optional(),
  etaSeconds: z.number().nonnegative().nullable().optional(),
  background: z.boolean().optional(),
  deadline: z.string().min(1).nullable().optional(),
});

/** Inferred raw job row. */
type RawQueueJob = z.infer<typeof QueueJobRowSchema>;

/**
 * Fills the defaults of one raw job row.
 *
 * @param raw - The row as the server sent it.
 * @returns The row the page renders.
 */
function toQueueJob(raw: RawQueueJob): QueueJob {
  return {
    id: raw.id,
    pool: raw.pool,
    kind: raw.kind,
    state: raw.state,
    attempts: raw.attempts ?? 0,
    projectId: raw.projectId ?? null,
    projectName: raw.projectName ?? null,
    editId: raw.editId ?? null,
    editTitle: raw.editTitle ?? null,
    priority: raw.priority ?? null,
    position: raw.position ?? raw.queuePosition ?? null,
    etaSeconds: raw.etaSeconds ?? null,
    background: raw.background ?? false,
    deadline: raw.deadline ?? null,
  };
}

/**
 * Boundary schema for a jobs list result: the named wrapper or
 * a bare list, both of which the frozen route family allows.
 */
const JobsResultSchema = z.union([
  z.object({ jobs: z.array(QueueJobRowSchema) }),
  z.array(QueueJobRowSchema),
]);

/**
 * Boundary schema for a cancel result: the job row bare, as the
 * frozen route answers, or wrapped under `job`.
 */
const CancelResultSchema = z.union([z.object({ job: QueueJobRowSchema }), QueueJobRowSchema]);

/**
 * Creates the queue API client.
 *
 * @param options - Base URL and optional fetch and language.
 * @returns The queue client.
 */
export function createQueueApiClient(options: QueueApiClientOptions): QueueApi {
  const failureLanguage = (): AppLanguage => {
    const value = typeof options.language === 'function' ? options.language() : options.language;
    return isAppLanguage(value) ? value : 'en';
  };
  const fetchFn: FetchLike =
    options.fetchFn ??
    ((url, init) =>
      fetch(url, {
        credentials: 'same-origin',
        ...(init?.method === undefined ? {} : { method: init.method }),
        ...(init?.headers === undefined ? {} : { headers: init.headers }),
        ...(init?.body === undefined ? {} : { body: init.body }),
        ...(init?.signal === undefined ? {} : { signal: init.signal }),
      }));

  /**
   * Builds the client-side finding for a failure with no server
   * finding, localised through the shell catalogue keys.
   *
   * @param kind - Which local failure happened.
   * @returns One error finding with {@link CLIENT_FAILURE_CODE}.
   */
  function clientFinding(
    kind: 'network' | 'unreadable' | 'malformed' | 'noResult' | 'requestFailed',
  ): ApiFinding {
    const keys = CLIENT_FAILURE_KEYS[kind];
    return {
      code: CLIENT_FAILURE_CODE,
      severity: 'error',
      message: translate(failureLanguage(), keys.message),
      hint: translate(failureLanguage(), keys.hint),
      data: { failureKind: kind },
    };
  }

  /**
   * Calls one jobs route and parses its envelope, turning every
   * failure mode into an {@link ApiError} with findings.
   *
   * @param path - Route path, for example `/api/jobs`.
   * @param resultSchema - Schema for the envelope result.
   * @param init - Optional method and JSON body.
   * @returns The parsed result value.
   */
  async function call<T>(
    path: string,
    resultSchema: z.ZodType<T>,
    init?: { method?: string; body?: unknown },
  ): Promise<T> {
    let response: { json?: () => Promise<unknown> };
    const fetchInit: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
    } = {
      ...(init?.method === undefined ? {} : { method: init.method }),
      ...(init?.body === undefined
        ? {}
        : {
            body: JSON.stringify(init.body),
            headers: { 'Content-Type': 'application/json' },
          }),
    };
    try {
      response = await fetchFn(`${options.baseUrl}${path}`, fetchInit);
    } catch {
      throw new ApiError([clientFinding('network')]);
    }
    let raw: unknown;
    try {
      if (response.json === undefined) {
        throw new Error('The reply had no JSON body.');
      }
      raw = await response.json();
    } catch {
      throw new ApiError([clientFinding('unreadable')]);
    }
    const envelope = z
      .strictObject({
        ok: z.boolean(),
        command: z.string().min(1),
        version: z.string().min(1),
        durationMs: z.number().nonnegative(),
        result: resultSchema.optional(),
        findings: z.array(ApiFindingSchema),
      })
      .safeParse(raw);
    if (!envelope.success) {
      throw new ApiError([clientFinding('malformed')]);
    }
    if (
      !envelope.data.ok ||
      envelope.data.findings.some((finding) => finding.severity === 'error')
    ) {
      throw new ApiError(
        envelope.data.findings.length === 0
          ? [clientFinding('requestFailed')]
          : envelope.data.findings,
      );
    }
    if (envelope.data.result === undefined) {
      throw new ApiError([clientFinding('noResult')]);
    }
    return envelope.data.result;
  }

  return {
    async listJobs(editId) {
      const path =
        editId === undefined ? '/api/jobs' : `/api/jobs?edit=${encodeURIComponent(editId)}`;
      const result = await call(path, JobsResultSchema);
      const rows = Array.isArray(result) ? result : result.jobs;
      return rows.map(toQueueJob);
    },
    async cancelJob(jobId, reason) {
      const result = await call(
        `/api/jobs/${encodeURIComponent(jobId)}/cancel`,
        CancelResultSchema,
        { method: 'POST', body: reason === undefined ? {} : { reason } },
      );
      return toQueueJob('job' in result ? result.job : result);
    },
  };
}
