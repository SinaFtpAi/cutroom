/**
 * Progress reporting for worker jobs (P9.05): the frozen event shape
 * of `plan/architecture.md` section 12, built from what an executor
 * reports, throttled to at most one event per job every 0.5 s with
 * the latest report coalesced into the next slot. The event stream
 * (P9.08) fans these out to clients; the CLI worker also prints them
 * as JSON lines so an operator watching a terminal sees the same
 * stream.
 */

/** Units a progress report can count (section 12, frozen). */
export type ProgressUnit = 'frames' | 'seconds' | 'bytes' | 'steps';

/**
 * What an executor reports about one running job. `done` and `total`
 * are cumulative counts in `unit`; when the executor omits `rate` and
 * `etaSeconds`, the throttle derives them from the counts and the
 * elapsed time since the job started, because every reporter would
 * otherwise redo the same small calculation.
 */
export interface WorkerProgressInput {
  /** Stage name shown to viewers, usually the node id or kind. */
  stage: string;
  /** Node the report is about; defaults to the stage. */
  node?: string;
  /** Executor phase hint (`node-start`, `node-progress`, `node-end`). */
  phase?: string;
  /** Cumulative amount finished, in `unit`. */
  done?: number;
  /** Cumulative amount expected, in `unit`, when known. */
  total?: number;
  /** Counting unit; defaults to `steps`. */
  unit?: ProgressUnit;
  /** Layer being rendered, for render jobs. */
  layer?: string;
  /** Reporter-measured rate in units per second. */
  rate?: number;
  /** Reporter-estimated seconds remaining. */
  etaSeconds?: number;
}

/**
 * One progress event in the frozen section 12 shape: at most one per
 * job every 0.5 s reaches the stream from a worker.
 */
export interface WorkerProgressEvent {
  /** Discriminant naming this event kind. */
  type: 'progress';
  /** Job id the event is about. */
  job: string;
  /** Edit id the job belongs to, or null for edit-less jobs. */
  edit: string | null;
  /** Station name, when the job payload names one. */
  station?: string;
  /** Node the event is about. */
  node: string;
  /** Stage name shown to viewers. */
  stage: string;
  /** Cumulative amount finished, in `unit`. */
  done?: number;
  /** Cumulative amount expected, in `unit`, when known. */
  total?: number;
  /** Counting unit. */
  unit: ProgressUnit;
  /** Units per second, derived when the reporter left it out. */
  rate?: number;
  /** Estimated seconds remaining, derived when left out. */
  etaSeconds?: number;
  /** Layer being rendered, when the report names one. */
  layer?: string;
}

/**
 * The job-state event a worker emits when a job settles (section 12:
 * a job's end sends `{type: "job", job, state}`).
 */
export interface WorkerJobStreamEvent {
  /** Discriminant naming this event kind. */
  type: 'job';
  /** Job id the event is about. */
  job: string;
  /** The job's state after the worker settled it. */
  state: 'done' | 'failed' | 'queued' | 'cancelled';
}

/**
 * Every event a worker can hand to the stream: progress while a job
 * runs, then one job-state event when it settles.
 */
export type WorkerStreamEvent = WorkerProgressEvent | WorkerJobStreamEvent;

/**
 * Default minimum interval between progress events of one job: the
 * 0.5 s the task and section 12 freeze for worker reporting.
 */
export const WORKER_PROGRESS_INTERVAL_MS = 500;

/**
 * Options for one job's {@link ProgressThrottle}.
 */
export interface ProgressThrottleOptions {
  /** Job id stamped on every event. */
  jobId: string;
  /** Edit id stamped on every event. */
  editId: string | null;
  /** Station name stamped on events, when the payload names one. */
  station?: string;
  /** Minimum milliseconds between emitted events; defaults to 500. */
  intervalMs?: number;
  /** Clock; injectable so tests advance time instead of waiting. */
  now: () => Date;
  /** Epoch milliseconds the job started, for rate derivation. */
  startedAtMs: number;
  /** Sink for emitted events. */
  emit: (event: WorkerProgressEvent) => void;
}

/**
 * Coalesces one job's progress reports into the section 12 stream:
 * the first report emits at once, reports inside the interval
 * replace the pending one instead of emitting, and the first report
 * after the interval emits (dropping the coalesced older one). A
 * final {@link ProgressThrottle.flush} at job settle emits the
 * pending report once, so the stream never loses the last stage a
 * job reached merely because it settled inside the window.
 */
export class ProgressThrottle {
  readonly #jobId: string;
  readonly #editId: string | null;
  readonly #station: string | undefined;
  readonly #intervalMs: number;
  readonly #now: () => Date;
  readonly #startedAtMs: number;
  readonly #emit: (event: WorkerProgressEvent) => void;
  #lastEmittedAtMs: number | null = null;
  #pending: WorkerProgressEvent | null = null;

  /**
   * @param options - Job identity, interval, clock and sink.
   */
  constructor(options: ProgressThrottleOptions) {
    this.#jobId = options.jobId;
    this.#editId = options.editId;
    this.#station = options.station;
    this.#intervalMs = options.intervalMs ?? WORKER_PROGRESS_INTERVAL_MS;
    this.#now = options.now;
    this.#startedAtMs = options.startedAtMs;
    this.#emit = options.emit;
  }

  /**
   * Reports one progress input, emitting it now or coalescing it
   * into the pending slot inside the throttle window.
   *
   * @param input - The executor's report.
   */
  report(input: WorkerProgressInput): void {
    const nowMs = this.#now().getTime();
    const event = this.#buildEvent(input, nowMs);
    if (this.#lastEmittedAtMs === null || nowMs - this.#lastEmittedAtMs >= this.#intervalMs) {
      this.#lastEmittedAtMs = nowMs;
      this.#pending = null;
      this.#emit(event);
      return;
    }
    this.#pending = event;
  }

  /**
   * Emits the coalesced pending report, when one exists. Called once
   * when the job settles so the final stage always reaches viewers.
   */
  flush(): void {
    if (this.#pending === null) {
      return;
    }
    const pending = this.#pending;
    this.#pending = null;
    this.#lastEmittedAtMs = this.#now().getTime();
    this.#emit(pending);
  }

  /**
   * Builds the frozen event for one report, deriving rate and ETA
   * from cumulative counts when the reporter omitted them: rate is
   * done over elapsed seconds, ETA is the remaining count over the
   * rate (zero once everything expected is done).
   *
   * @param input - The executor's report.
   * @param nowMs - Report time in epoch milliseconds.
   * @returns The frozen progress event.
   */
  #buildEvent(input: WorkerProgressInput, nowMs: number): WorkerProgressEvent {
    const elapsedSeconds = (nowMs - this.#startedAtMs) / 1000;
    let rate = input.rate;
    if (rate === undefined && input.done !== undefined && elapsedSeconds > 0) {
      rate = input.done / elapsedSeconds;
    }
    let etaSeconds = input.etaSeconds;
    if (
      etaSeconds === undefined &&
      rate !== undefined &&
      rate > 0 &&
      input.total !== undefined &&
      input.done !== undefined
    ) {
      etaSeconds = Math.max(input.total - input.done, 0) / rate;
    }
    const node = input.node ?? input.stage;
    return {
      type: 'progress',
      job: this.#jobId,
      edit: this.#editId,
      ...(this.#station === undefined ? {} : { station: this.#station }),
      node,
      stage: input.stage,
      ...(input.done === undefined ? {} : { done: input.done }),
      ...(input.total === undefined ? {} : { total: input.total }),
      unit: input.unit ?? 'steps',
      ...(rate === undefined ? {} : { rate }),
      ...(etaSeconds === undefined ? {} : { etaSeconds }),
      ...(input.layer === undefined ? {} : { layer: input.layer }),
    };
  }
}
