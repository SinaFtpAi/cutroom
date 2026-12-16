import { computeMetrics } from './compute.js';
import type { MetricsReport } from './report-types.js';
import { InMemoryMetricsSource } from './source.js';
import type { MetricsSource } from './source.js';

/** Options for {@link MetricsService}: source and clock. */
export interface MetricsServiceOptions {
  /** Row source; an empty in-memory source when unset. */
  source?: MetricsSource;
  /** Clock used for `generatedAt`; defaults to the wall clock. */
  now?: () => Date;
}

/**
 * Serves the factory metrics report (P13.07, F-135): loads the section
 * 11 rows through the injected {@link MetricsSource} and computes the
 * report. The HTTP `/api/metrics` handler calls {@link report}.
 */
export class MetricsService {
  /** Metric row source. */
  readonly #source: MetricsSource;
  /** Clock for `generatedAt`. */
  readonly #now: () => Date;

  /**
   * @param options - Source and clock knobs; both have safe defaults.
   */
  constructor(options: MetricsServiceOptions = {}) {
    this.#source = options.source ?? new InMemoryMetricsSource();
    this.#now = options.now ?? ((): Date => new Date());
  }

  /**
   * Loads the current rows and computes the report.
   *
   * @returns The complete metrics report.
   */
  async report(): Promise<MetricsReport> {
    const dataset = await this.#source.load();
    return computeMetrics(dataset, { now: this.#now() });
  }
}
