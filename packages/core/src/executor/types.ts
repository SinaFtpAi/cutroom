import type { Finding } from '../findings.js';
import type { Asset, Logger, NodeKindLookup } from '../graph.js';
import type { IssueEventSink } from '../issues/events.js';
import type { Locks } from '../locks.js';
import type { ProgressSink } from '../progress.js';
import type { RunState } from '../runstate.js';
import type { Rate } from '../time.js';

/**
 * Finding code for a node execution that failed, whose underlying error
 * does not already carry a registered finding code.
 */
export const EXECUTOR_NODE_FAILED_CODE = 'CR-E4304' as const;

/**
 * Finding code for an invalid executor argument, such as a job count
 * below one or a memory budget below a node's own declaration.
 */
export const EXECUTOR_ARGUMENT_CODE = 'CR-E4305' as const;

/**
 * Finding code for a run cut short by the caller's abort signal (the
 * SIGINT or SIGTERM the CLI forwards): finished nodes stay done in the
 * saved state, so the next run resumes instead of restarting.
 */
export const EXECUTOR_INTERRUPTED_CODE = 'CR-E4306' as const;

/**
 * Finding code for a selected node's params that its kind's registered
 * params schema rejects. Raised before any lock is taken or work
 * starts, so a bad plan fails at once (R5b P1 major 5).
 */
export const EXECUTOR_PARAMS_INVALID_CODE = 'CR-E4307' as const;

/** Run id shape: one safe directory name under `.cutwright/runs/`. */
export const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Delay between memory and decoder semaphore polls while a node waits. */
export const RESOURCE_POLL_INTERVAL_MS = 5;

/**
 * Options for one {@link executePlan} run.
 */
export interface ExecutePlanOptions {
  /** Lookup of the kinds the plan names. */
  registry: NodeKindLookup;
  /** Folder the run's state and locks live under (the edit folder). */
  editDir: string;
  /** Folder holding node working and output files for this run. */
  workDir: string;
  /**
   * Assets that exist before the plan runs, keyed by asset key: the inputs
   * no plan node produces (source media, for example). Their hashes feed
   * cache keys, so a caller that cannot name an input's hash cannot get a
   * correct cache hit for the node consuming it.
   */
  inputAssets?: Readonly<Record<string, Asset>>;
  /** Cache root for node results; omit each run to disable caching. */
  cacheRootDir?: string;
  /** Concurrent node limit; must be a whole number of at least 1. */
  jobs: number;
  /** Total memory budget in megabytes across running nodes. */
  memoryBudgetMb: number;
  /** Timeline rate handed to every node context. */
  rate: Rate;
  /** Logger handed to every node context. */
  log: Logger;
  /** Progress receiver; omit to run silently. */
  progress?: ProgressSink;
  /** Machine locks the executor takes; omit for the file locks of section 9. */
  locks?: Locks;
  /** Aborts the run: running nodes see their signal fire and reset to pending. */
  signal?: AbortSignal;
  /** Tool versions folded into every cache key. */
  tools?: Record<string, string>;
  /** Ignores cached results (like `--no-cache`) when true. */
  noCache?: boolean;
  /** Nodes to re-run regardless of the cache, from a plan selection. */
  forcedNodeIds?: readonly string[];
  /**
   * Run id naming the persisted run directory
   * (`<editDir>/.cutwright/runs/<runId>/`). When omitted, a fresh id is
   * generated; resume callers pass the id of the run they continue so its
   * `state.json` is updated in place and its done nodes are reused.
   */
  runId?: string;
  /**
   * Previous run state merged into this run: nodes recorded `done` there
   * are reused (skipping execution) unless forced or non-deterministic,
   * and every other node starts fresh as `pending`. When omitted, the
   * state persisted under `runId` is loaded instead.
   */
  previousState?: RunState;
  /** Clock override for state timestamps; tests pass a fixed instant. */
  now?: () => string;
  /**
   * Keeps loaded records for nodes outside this plan in the persisted
   * state instead of dropping them: a `--from` slice run must not erase
   * the ancestor records a later resume still needs. Callers passing a
   * previous state from another run set this; the default keeps the
   * strict wrong-state refusal.
   */
  preservePreviousRecords?: boolean;
  /**
   * Issue event receiver (task P7.09 step 4): when supplied, the
   * executor records one issue event per failed node and, when a run
   * finishes with error findings, one event per finding code. The
   * caller binds the sink to the workspace issue store; a sink
   * failure never changes the run outcome.
   */
  issueSink?: IssueEventSink;
  /**
   * Preset family `<creator>/<kind>` folded into issue fingerprints,
   * when the caller knows it; omitted fingerprints hash without it.
   */
  presetFamily?: string;
}

/**
 * Outcome of one successful {@link executePlan} run.
 */
export interface RunOutcome {
  /** Exit code the CLI reports: 0 finished, 3 waiting on a human gate. */
  exitCode: 0 | 3;
  /** Node that stopped the run at a human gate, when {@link RunOutcome.exitCode} is 3. */
  waitingNodeId?: string;
  /** Persisted run state after the run, mirroring `state.json`. */
  state: RunState;
  /** Assets produced, reused or supplied, keyed by asset key. */
  assets: Record<string, Asset>;
  /** Findings collected from nodes and lock takeover during the run. */
  findings: Finding[];
}
