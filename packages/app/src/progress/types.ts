/**
 * App-side shapes for live progress (task P10.11, `plan/factory.md`
 * section 3.3 and the frozen progress event of `plan/architecture.md`
 * section 12). One snapshot is one job, narrowed to one layer when
 * the event names one: a draft renders one bar per layer, a station
 * strip and an edit card each render one bar over the snapshots
 * they own. Times are milliseconds since the epoch, stamped by
 * the fold that applies the events, because the frozen event shape
 * carries none.
 */

/**
 * The life state of one job as the bars show it. The queue rows
 * keep the scheduler words (`queued`, `leased`, `done`, `failed`,
 * `cancelled`); a leased job reads as running here.
 */
export type ProgressState = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

/**
 * The unit one progress event counts in, frozen from section 12.
 */
export type ProgressUnit = 'frames' | 'seconds' | 'bytes' | 'steps';

/**
 * One job-layer progress snapshot: the last event seen for its
 * key, with the first-seen time kept so elapsed time can be shown
 * for work with no known end. Absent numbers stay null instead of
 * being invented: a bar without a total is indeterminate.
 */
export interface ProgressSnapshot {
  /** Snapshot key: {@link snapshotKey} of the job, layer and node. */
  key: string;
  jobId: string;
  editId: string | null;
  stationId: string | null;
  node: string;
  stage: string;
  layer: string | null;
  state: ProgressState;
  done: number | null;
  total: number | null;
  unit: ProgressUnit | null;
  rate: number | null;
  etaSeconds: number | null;
  /** Fold time of the first event for this key, or null before it. */
  startedAtMs: number | null;
  /** Fold time of the newest event for this key. */
  updatedAtMs: number | null;
}

/**
 * Which snapshots one panel, strip or card shows.
 */
export interface ProgressSnapshotFilter {
  jobId?: string | undefined;
  editId?: string | undefined;
  stationId?: string | undefined;
}
