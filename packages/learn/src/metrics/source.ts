import type { MetricsDataset } from './types.js';

/**
 * The persistence seam behind the metrics report: a PostgreSQL adapter
 * in the server loads the section 11 rows from the database (through
 * `packages/db`, the only SQL home); tests and the dev server use
 * {@link InMemoryMetricsSource}.
 */
export interface MetricsSource {
  /**
   * Loads the current metrics input rows.
   *
   * @returns A complete dataset (empty arrays allowed).
   */
  load(): Promise<MetricsDataset>;
}

/**
 * Builds an empty dataset: every section 11 row list starts empty, so
 * an unwired dev server reports honest zeroes and null rates.
 *
 * @returns A fresh empty dataset.
 */
export function emptyMetricsDataset(): MetricsDataset {
  return {
    edits: [],
    stations: [],
    stationEvents: [],
    holds: [],
    uploads: [],
    issues: [],
    issueEvents: [],
    judgeScores: [],
    agentRuns: [],
    jobs: [],
    runs: [],
    runNodes: [],
  };
}

/**
 * In-memory metrics source for tests and the dev server: stores a deep
 * copy of the seeded dataset and returns a fresh copy per load so a
 * caller can never mutate the source's rows.
 */
export class InMemoryMetricsSource implements MetricsSource {
  /** The stored dataset. */
  readonly #dataset: MetricsDataset;

  /**
   * @param dataset - Seeded rows; omitted lists start empty.
   */
  constructor(dataset: Partial<MetricsDataset> = {}) {
    this.#dataset = structuredClone({
      edits: dataset.edits ?? [],
      stations: dataset.stations ?? [],
      stationEvents: dataset.stationEvents ?? [],
      holds: dataset.holds ?? [],
      uploads: dataset.uploads ?? [],
      issues: dataset.issues ?? [],
      issueEvents: dataset.issueEvents ?? [],
      judgeScores: dataset.judgeScores ?? [],
      agentRuns: dataset.agentRuns ?? [],
      jobs: dataset.jobs ?? [],
      runs: dataset.runs ?? [],
      runNodes: dataset.runNodes ?? [],
    });
  }

  /**
   * Returns a copy of the stored dataset.
   *
   * @returns A deep copy of every row list.
   */
  load(): Promise<MetricsDataset> {
    return Promise.resolve(structuredClone(this.#dataset));
  }
}
