import type { JobRow, QueueJobView } from '@cutwright/db';

/**
 * Shared job fixtures for the scheduler tests (P9.04): one builder for
 * the pure ordering view every simulation uses and one for a stored job
 * row the Scheduler glue tests feed to their fake database.
 */
let jobCounter = 0;

/**
 * Builds one queued job view with sensible defaults; each test overrides
 * only the fields it exercises.
 *
 * @param overrides - Fields to replace.
 * @returns The job view.
 */
export function makeJobView(overrides: Partial<QueueJobView> = {}): QueueJobView {
  jobCounter += 1;
  return {
    id: `job-${String(jobCounter)}`,
    pool: 'light',
    kind: 'transcribe',
    state: 'queued',
    background: false,
    priority: 1,
    deadline: null,
    projectId: 'project-a',
    notBefore: new Date('2026-01-01T00:00:00.000Z'),
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

/**
 * Builds one stored job row with defaults; each test overrides what it
 * exercises.
 *
 * @param overrides - Fields to replace.
 * @returns The job row.
 */
export function makeJobRow(overrides: Partial<JobRow> = {}): JobRow {
  jobCounter += 1;
  return {
    id: `job-${String(jobCounter)}`,
    pool: 'light',
    kind: 'transcribe',
    edit_id: null,
    project_id: 'project-a',
    priority: 1,
    deadline: null,
    background: false,
    payload: {},
    state: 'queued',
    attempts: 0,
    lease_owner: null,
    lease_expires_at: null,
    not_before: new Date('2026-01-01T00:00:00.000Z'),
    eta_seconds: null,
    created_at: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}
