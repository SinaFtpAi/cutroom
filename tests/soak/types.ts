import type { JobPool } from '../../packages/db/src/index.js';
import type { ProjectPriority, ProjectRole } from '../../packages/schema/src/index.js';

/**
 * The P14.04 soak harness observation and report shapes
 * (`plan/testing.md` section 9 row S). The scenario runner produces one
 * {@link SoakObservation}; {@link evaluateSoakReport} turns it into row S
 * checks and numbers without side effects, so the same observation can be
 * evaluated locally, in CI and against a staging VM run.
 */

/** Row S scenario constants shared by the simulation and its report. */
export const SOAK_CONSTANTS = {
  durationHours: 24,
  projectCount: 3,
  operatorCount: 5,
  editCount: 20,
  pressureHours: 2,
  pressureStartHour: 19,
  workerKillIntervalHours: 2,
  serverRestarts: 1,
  etaTolerance: 0.25,
  etaPassFraction: 0.9,
  fairShareTolerance: 0.2,
  apiP95LimitMs: 300,
  memoryCapMb: 16_384,
  /** Deploy compose memory limits for the real server and worker processes. */
  serverCapMb: 3_072,
  workerCapMb: 4_096,
  /** Factory default disk reserve (`disk_reserve_gb`), in decimal bytes. */
  diskReserveBytes: 50_000_000_000,
} as const;

/** One drafting pass's adapter evidence. */
export interface SoakDraftObservation {
  editId: string;
  station: string;
  /** Built-in adapter name that produced the draft (`fake` for the soak). */
  adapter: string;
}

/** Stable ids of the ten row S checks in report order. */
export const SOAK_ROW_CHECK_IDS = [
  'no-job-lost-or-run-twice',
  'pressure-backoff',
  'killed-worker-resume',
  'memory-caps',
  'disk-reserve',
  'fair-share',
  'urgent-next',
  'eta-accuracy',
  'event-stream-reconnect',
  'api-p95',
] as const;

/** One row S check id. */
export type SoakCheckId = (typeof SOAK_ROW_CHECK_IDS)[number];

/** One operator action recorded by a scripted API client. */
export interface SoakOperatorAction {
  kind: 'hold' | 'note' | 'direct-change' | 'approve';
  /** Logical hour inside the 24-hour window when the action was scheduled. */
  atHour: number;
  /** Logical hour when the action actually executed during the soak. */
  executedAtHour: number;
  /** Real wall-clock delay awaited before sending the HTTP request. */
  delayMs: number;
}

/** One simulated operator account and its API actions. */
export interface SoakOperatorObservation {
  id: string;
  name: string;
  role: ProjectRole;
  actions: SoakOperatorAction[];
}

/** One project's workload and scheduler share. */
export interface SoakProjectObservation {
  id: string;
  name: string;
  priority: ProjectPriority;
  /** Number of fixture edits belonging to the project. */
  edits: number;
  /** Completed job seconds the scheduler served for this project. */
  slotSeconds: number;
}

/** One fixture edit entering the station line. */
export interface SoakEditObservation {
  id: string;
  projectId: string;
  title: string;
  stagesQueued: number;
}

/** One simulated job while it waits, runs, gets killed and settles. */
export interface SoakJobObservation {
  id: string;
  projectId: string;
  editId: string;
  pool: JobPool;
  kind: string;
  priority: number;
  background: boolean;
  createdAtSeconds: number;
  startedAtSeconds: number;
  finishedAtSeconds: number | null;
  state: 'queued' | 'leased' | 'done' | 'failed' | 'cancelled';
  leaseOwners: string[];
  /** Node ids in plan order. */
  nodeIds: string[];
  /**
   * Every node execution in order across attempts. A node id must appear
   * exactly once when the job finishes; a repeated id is work redone after
   * a killed worker.
   */
  nodeExecutions: string[];
  /** Number of terminal `done` settlements; more than one is a double run. */
  completions: number;
  peakMb: number;
  memoryCapMb: number;
  /** Last queue-wait estimate in seconds before the job was claimed. */
  etaSeconds: number | null;
  killed: boolean;
}

/** One worker process kill event. */
export interface SoakKillObservation {
  atHour: number;
  workerId: string;
  /** Job the killed worker was running, or null when the worker was idle. */
  jobId: string | null;
}

/** One claim observation for the pressure and urgent-order checks. */
export interface SoakClaimObservation {
  atHour: number;
  pool: JobPool;
  background: boolean;
  pressureBlocked: boolean;
  workerId: string;
  jobId: string;
}

/** One claimable job held back solely by host pressure. */
export interface SoakBlockedCandidate {
  atHour: number;
  jobId: string;
  pool: JobPool;
  background: boolean;
  kind: string;
}

/** One claim's priority evidence for the urgent-next rule. */
export interface SoakUrgentCheck {
  atHour: number;
  pool: JobPool;
  urgentWaiting: boolean;
  maxWaitingPriority: number;
  claimedPriority: number;
}

/** One process memory measurement against its cap. */
export interface SoakMemorySample {
  processId: string;
  role: 'server' | 'worker' | 'child';
  capMb: number;
  peakMb: number;
}

/** Disk reserve measurements over the run. */
export interface SoakDiskObservation {
  /** Free bytes on the real run filesystem at start. */
  initialFreeBytes: number;
  /** Lowest free-space sample read from `statfs` during the run. */
  minFreeBytes: number;
  /** Configured reserve bytes admitted against. */
  reserveBytes: number;
  /** Real bytes written by job outputs and upload probes. */
  outputsWrittenBytes: number;
  /** Real filesystem free-space samples taken during the run. */
  samples: number;
  /** Server disk-admission checks exercised through HTTP. */
  admissionChecks: number;
  /** Oversized admissions the server refused with `CR-E9613`. */
  admissionRefusals: number;
}

/** Event-stream disconnect and reconnect evidence over the run. */
export interface SoakEventStreamObservation {
  disconnects: number;
  reconnects: number;
  replayedEvents: number;
  missedEvents: number;
  resyncs: number;
  /** True only when the restart replaced the OS server process and replayed via SSE. */
  restartProcessVerified: boolean;
}

/** Raw facts one soak run hands to the evaluator. */
export interface SoakObservation {
  environment: 'local-accelerated' | 'staging-vm';
  startedAtIso: string;
  simulatedHours: number;
  /** Pressure duration measured from observed simulation ticks. */
  pressureSeconds: number;
  pressureTicks: number;
  serverRestarts: number;
  projects: SoakProjectObservation[];
  operators: SoakOperatorObservation[];
  edits: SoakEditObservation[];
  drafts: SoakDraftObservation[];
  jobs: SoakJobObservation[];
  kills: SoakKillObservation[];
  claims: SoakClaimObservation[];
  blockedCandidates: SoakBlockedCandidate[];
  urgentChecks: SoakUrgentCheck[];
  memorySamples: SoakMemorySample[];
  disk: SoakDiskObservation;
  eventStream: SoakEventStreamObservation;
  apiLatenciesMs: number[];
  /** Where the API latency samples were taken. */
  apiMeasurement: 'during-soak' | 'drill-only';
  /** Logical clock tick used to bucket ETA tolerances. */
  clockTickSeconds: number;
}

/** One row S check verdict with its evidence and numbers. */
export interface SoakCheckResult {
  id: SoakCheckId;
  label: string;
  pass: boolean;
  evidence: string;
  numbers: Record<string, number | boolean>;
}

/** The evaluated soak report, ready for the review markdown. */
export interface SoakReport {
  observation: SoakObservation;
  checks: SoakCheckResult[];
  passed: boolean;
  numbers: Record<string, number | string | boolean>;
}
