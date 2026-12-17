import type { JobPool, QueueJobView } from '../../packages/db/src/index.js';

import {
  DRILL_PROJECT_EDIT_COUNTS,
  DRILL_PROJECT_IDS,
  DRILL_PROJECT_NAMES,
} from './operator-drill.js';
import type { OperatorDrillResult } from './operator-drill.js';
import { SOAK_CONSTANTS } from './types.js';
import type { SoakEditObservation, SoakJobObservation } from './types.js';

/**
 * Scenario builders for the P14.04 soak harness: the three projects,
 * twenty fixture edits, the six pipeline stages, and the mutable job
 * records the scheduler simulation advances over 24 logical hours.
 */

/** Logical clock tick in seconds (matches the 10 s PSI refresh). */
export const TICK_SECONDS = 10;
/** Seconds of one logical work unit (sets job durations). */
const UNIT_SECONDS = 75;
/** Total work units one project gets, so equal projects share equally. */
const PROJECT_WORK_UNITS = 420;
/** A dead worker's lease expires after the frozen 60 seconds. */
export const LEASE_SECONDS = 60;
/** Slots per pool for the soak instance (one worker per pool). */
export const POOL_SLOTS: Record<JobPool, number> = { heavy: 1, render: 1, light: 1, agent: 1 };
/** Node count per simulated job for the killed-worker resume proof. */
export const NODES_PER_JOB = 4;
/** Bytes per megabyte for disk accounting. */
const BYTES_PER_MB = 1024 * 1024;

/** One pipeline stage a fixture edit queues. */
interface StageSpec {
  name: string;
  pool: JobPool;
  kind: string;
  weight: number;
  memoryCapMb: number;
  outputMb: number;
}

/** The six stages of every fixture edit (weights sum to 50). */
const STAGES: readonly StageSpec[] = [
  { name: 'ingest', pool: 'light', kind: 'ingest', weight: 4, memoryCapMb: 512, outputMb: 300 },
  { name: 'proxy', pool: 'render', kind: 'proxy', weight: 6, memoryCapMb: 1024, outputMb: 120 },
  {
    name: 'transcribe',
    pool: 'heavy',
    kind: 'transcribe',
    weight: 20,
    memoryCapMb: 4096,
    outputMb: 20,
  },
  {
    name: 'rough-cut',
    pool: 'agent',
    kind: 'draft-rough-cut',
    weight: 4,
    memoryCapMb: 512,
    outputMb: 50,
  },
  {
    name: 'captions',
    pool: 'agent',
    kind: 'draft-captions',
    weight: 4,
    memoryCapMb: 512,
    outputMb: 10,
  },
  {
    name: 'final',
    pool: 'heavy',
    kind: 'final-encode',
    weight: 12,
    memoryCapMb: 2048,
    outputMb: 700,
  },
];

/** Mutable simulation job: the observation plus scheduling internals. */
export interface SimJob extends SoakJobObservation {
  durationSeconds: number;
  completedNodes: number;
  attemptProgressSeconds: number;
  leaseExpiresAtSeconds: number | null;
  notBeforeSeconds: number;
  dead: boolean;
  stageName: string;
  outputBytes: number;
}

/** One project with equal total work across the three projects. */
export interface SimProject {
  id: string;
  name: string;
  priority: 'normal';
  editCount: number;
  perEditUnits: number;
}

/**
 * Builds the three projects and the edit-to-project order for the
 * twenty fixture edits, interleaved so all three stay active together.
 *
 * @returns Projects and the project of each edit in release order.
 */
export function buildProjects(): { projects: SimProject[]; editProjects: SimProject[] } {
  const projects: SimProject[] = DRILL_PROJECT_IDS.map((id, index) => {
    const editCount = DRILL_PROJECT_EDIT_COUNTS[index] ?? 0;
    return {
      id,
      name: DRILL_PROJECT_NAMES[index] ?? `Project ${String(index)}`,
      priority: 'normal',
      editCount,
      perEditUnits: PROJECT_WORK_UNITS / Math.max(editCount, 1),
    };
  });
  const editProjects: SimProject[] = [];
  let cursor = 0;
  while (editProjects.length < SOAK_CONSTANTS.editCount) {
    const project = projects[cursor % projects.length];
    if (project === undefined) {
      break;
    }
    if (editProjects.filter((candidate) => candidate === project).length < project.editCount) {
      editProjects.push(project);
    }
    cursor += 1;
  }
  return { projects, editProjects };
}

/**
 * Computes one job's tick-aligned duration from its stage weight and the
 * owning project's equal-work budget.
 *
 * @param stage - Stage spec.
 * @param perEditUnits - Work units one edit of this project gets.
 * @returns Duration in seconds, a whole number of ticks.
 */
function stageDurationSeconds(stage: StageSpec, perEditUnits: number): number {
  const raw = (stage.weight * perEditUnits * UNIT_SECONDS) / 50;
  return Math.max(TICK_SECONDS, Math.round(raw / TICK_SECONDS) * TICK_SECONDS);
}

/**
 * Creates one mutable simulation job record from stage and project facts.
 * Its peak starts at zero and is replaced by a real child-process peak
 * measured during the soak; the simulation never invents a clamped value.
 *
 * @param input - Identity, schedule and resource facts.
 * @returns The job ready for the tick loop.
 */
export function makeSimJob(input: {
  id: string;
  projectId: string;
  editId: string;
  pool: JobPool;
  kind: string;
  stageName: string;
  priority: number;
  background: boolean;
  createdAtSeconds: number;
  durationSeconds: number;
  memoryCapMb: number;
  outputMb: number;
}): SimJob {
  const nodeIds = Array.from({ length: NODES_PER_JOB }, (_value, index) => `n${String(index + 1)}`);
  return {
    id: input.id,
    projectId: input.projectId,
    editId: input.editId,
    pool: input.pool,
    kind: input.kind,
    priority: input.priority,
    background: input.background,
    createdAtSeconds: input.createdAtSeconds,
    startedAtSeconds: -1,
    finishedAtSeconds: null,
    state: 'queued',
    leaseOwners: [],
    nodeIds,
    nodeExecutions: [],
    completions: 0,
    peakMb: 0,
    memoryCapMb: input.memoryCapMb,
    etaSeconds: null,
    killed: false,
    durationSeconds: input.durationSeconds,
    completedNodes: 0,
    attemptProgressSeconds: 0,
    leaseExpiresAtSeconds: null,
    notBeforeSeconds: input.createdAtSeconds,
    dead: false,
    stageName: input.stageName,
    outputBytes: input.outputMb * BYTES_PER_MB,
  };
}

/**
 * Projects one simulated job into the frozen queue-ordering view.
 *
 * @param job - Job to view.
 * @param originMs - Logical run start in epoch milliseconds.
 * @returns The queue view.
 */
export function queueView(job: SimJob, originMs: number): QueueJobView {
  return {
    id: job.id,
    pool: job.pool,
    kind: job.kind,
    state: job.state,
    background: job.background,
    priority: job.priority,
    deadline: null,
    projectId: job.projectId,
    notBefore: new Date(originMs + job.notBeforeSeconds * 1000),
    createdAt: new Date(originMs + job.createdAtSeconds * 1000),
    leaseExpiresAt: null,
  };
}

/**
 * One run row from the SQL window (`runs` joined to its job): the real
 * `projectSlotSeconds` and the in-memory simulation share this shape.
 */
export interface SlotRunSample {
  pool: JobPool;
  projectId: string | null;
  startedAtSeconds: number;
  /** Null while the run is still open; `now` stands in for it, as in SQL. */
  endedAtSeconds: number | null;
}

/**
 * Mirrors `projectSlotSeconds` SQL exactly over run samples: the window
 * starts at `currentSeconds - 3600` on `r.started_at`, the sum is
 * `coalesce(ended_at, now) - started_at`, and projects with null ids are
 * excluded. Kept beside the simulation so a differential test can compare
 * it with the real database query.
 *
 * @param runs - Run samples of every pool.
 * @param pool - Pool being claimed.
 * @param currentSeconds - Logical now.
 * @returns Slot seconds by project id.
 */
export function slotSecondsFromRuns(
  runs: readonly SlotRunSample[],
  pool: JobPool,
  currentSeconds: number,
): Map<string, number> {
  const windowStart = currentSeconds - 3600;
  const used = new Map<string, number>();
  for (const run of runs) {
    if (run.pool !== pool || run.projectId === null) {
      continue;
    }
    if (run.startedAtSeconds < windowStart) {
      continue;
    }
    const endedAt = run.endedAtSeconds ?? currentSeconds;
    const elapsed = endedAt - run.startedAtSeconds;
    used.set(run.projectId, (used.get(run.projectId) ?? 0) + elapsed);
  }
  return used;
}

/**
 * Reads the rolling-hour slot seconds per project for one pool, exactly
 * matching the SQL claim window: runs whose `started_at` is at or after
 * `now - 1 hour`, summed as `ended_at - started_at` (or `now - started_at`
 * while open), never a completed job's full duration after its finish
 * left the window.
 *
 * @param jobs - All simulation jobs.
 * @param pool - Pool being claimed.
 * @param currentSeconds - Logical now.
 * @returns Slot seconds by project id.
 */
export function rollingSlotSeconds(
  jobs: readonly SimJob[],
  pool: JobPool,
  currentSeconds: number,
): Map<string, number> {
  const runs: SlotRunSample[] = [];
  for (const job of jobs) {
    if (job.pool !== pool || job.startedAtSeconds < 0) {
      continue;
    }
    if (job.state === 'done' && job.finishedAtSeconds !== null) {
      runs.push({
        pool: job.pool,
        projectId: job.projectId,
        startedAtSeconds: job.startedAtSeconds,
        endedAtSeconds: job.finishedAtSeconds,
      });
    } else if (job.state === 'leased' && !job.dead) {
      runs.push({
        pool: job.pool,
        projectId: job.projectId,
        startedAtSeconds: job.startedAtSeconds,
        endedAtSeconds: null,
      });
    }
  }
  return slotSecondsFromRuns(runs, pool, currentSeconds);
}

/** Seed result handed back to the scheduler simulation loop. */
export interface ScenarioJobs {
  projects: SimProject[];
  edits: SoakEditObservation[];
  jobs: SimJob[];
}

/**
 * Builds all scenario jobs: every fixture edit's six stages enter the
 * queues at hour 0, and one late heavy encode plus background learning
 * work arrive during the pressure window so pressure backoff has
 * eligible work to hold back.
 *
 * @param drill - The completed operator drill providing edit identities.
 * @returns Projects, edit records and mutable jobs.
 */
export function buildScenarioJobs(drill: OperatorDrillResult): ScenarioJobs {
  const { projects, editProjects } = buildProjects();
  const edits: SoakEditObservation[] = [];
  const jobs: SimJob[] = [];
  const editRecords: { id: string; project: SimProject; title: string }[] = [];

  for (let index = 0; index < SOAK_CONSTANTS.editCount; index += 1) {
    const project = editProjects[index];
    if (project === undefined) {
      continue;
    }
    const editId = drill.edits[index]?.id ?? `edit-${String(index + 1)}`;
    const title = drill.edits[index]?.title ?? `Fixture edit ${String(index + 1)}`;
    editRecords.push({ id: editId, project, title });
    edits.push({ id: editId, projectId: project.id, title, stagesQueued: STAGES.length });
  }
  for (const [editIndex, edit] of editRecords.entries()) {
    for (const stage of STAGES) {
      // Mark one early transcribe job per project urgent so the queue has
      // real contested urgent claims; edit order interleaves the projects.
      const priority = stage.name === 'transcribe' && editIndex < 3 ? 3 : 1;
      jobs.push(
        makeSimJob({
          id: `${edit.id}-${stage.name}`,
          projectId: edit.project.id,
          editId: edit.id,
          pool: stage.pool,
          kind: stage.kind,
          stageName: stage.name,
          priority,
          background: false,
          createdAtSeconds: 0,
          durationSeconds: stageDurationSeconds(stage, edit.project.perEditUnits),
          memoryCapMb: stage.memoryCapMb,
          outputMb: stage.outputMb,
        }),
      );
    }
  }

  const pressureStartSeconds = SOAK_CONSTANTS.pressureStartHour * 3600;
  jobs.push(
    makeSimJob({
      id: 'late-maintenance-encode',
      projectId: projects[0]?.id ?? DRILL_PROJECT_IDS[0],
      editId: edits[0]?.id ?? 'edit-1',
      pool: 'heavy',
      kind: 'final-encode',
      stageName: 'final',
      priority: 1,
      background: false,
      createdAtSeconds: pressureStartSeconds,
      durationSeconds: 1200,
      memoryCapMb: 2048,
      outputMb: 120,
    }),
  );
  // Foreground light work arriving inside the pressure window so the
  // pressure check sees allowed foreground claims alongside blocked heavy
  // and background candidates instead of passing with an empty window.
  jobs.push(
    makeSimJob({
      id: 'pressure-foreground-maintenance',
      projectId: projects[0]?.id ?? DRILL_PROJECT_IDS[0],
      editId: edits[0]?.id ?? 'edit-1',
      pool: 'light',
      kind: 'ingest',
      stageName: 'ingest',
      priority: 1,
      background: false,
      createdAtSeconds: pressureStartSeconds + 60,
      durationSeconds: 300,
      memoryCapMb: 512,
      outputMb: 2,
    }),
  );
  for (const [index, project] of projects.entries()) {
    jobs.push(
      makeSimJob({
        id: `background-learning-${String(index + 1)}`,
        projectId: project.id,
        editId: edits[0]?.id ?? 'edit-1',
        pool: 'light',
        kind: 'learning',
        stageName: 'learning',
        priority: 1,
        background: true,
        createdAtSeconds: pressureStartSeconds + 6 * 60 + index * 60,
        durationSeconds: 600,
        memoryCapMb: 512,
        outputMb: 5,
      }),
    );
  }
  return { projects, edits, jobs };
}
