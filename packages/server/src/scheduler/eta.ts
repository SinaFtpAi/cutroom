import { throwSchedulerConfigError } from './slots.js';

/**
 * Job time estimates and queue ETAs (P9.04, section 13): each job's
 * estimate comes from the host bench file scaled by its input
 * duration, corrected by the median actual/estimate ratio of the last
 * 50 runs of its kind; a queued job's ETA is the sum of the estimates
 * ahead of it in its pool divided by the pool's slots.
 */

/**
 * One finished run's estimate versus what it really took, for the
 * correction median.
 */
export interface EstimateSample {
  estimateSeconds: number;
  actualSeconds: number;
}

/**
 * Bench facts for one job: what the bench measured, and for how much
 * input, so a job's own input duration can scale it.
 */
export interface BenchEstimateInput {
  /** Seconds the bench measured for its reference input. */
  benchSeconds: number;
  /** Duration of the bench's reference input, in seconds. */
  benchInputDurationSeconds: number;
  /** Duration of this job's input, in seconds. */
  inputDurationSeconds: number;
  /** Median actual/estimate correction; 1 (uncorrected) by default. */
  correctionFactor?: number;
}

/**
 * The middle value of a list (the mean of the two middle values for an
 * even count); 0 for an empty list, so callers can treat "no history"
 * as a zero correction input rather than an error.
 *
 * @param values - The values to take the median of.
 * @returns The median.
 */
export function median(values: readonly number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((first, second) => first - second);
  const middleIndex = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[middleIndex] ?? 0;
  }
  return ((sorted[middleIndex - 1] ?? 0) + (sorted[middleIndex] ?? 0)) / 2;
}

/**
 * The correction factor for one job kind: the median ratio of actual
 * to estimate over the last 50 runs. Samples with a non-positive
 * estimate cannot form a ratio and are ignored; with no usable
 * history the bench number stands uncorrected (factor 1).
 *
 * @param samples - Past runs, oldest first.
 * @returns The multiplier to apply to bench estimates.
 */
export function estimateCorrectionFactor(samples: readonly EstimateSample[]): number {
  const recentSamples = samples.slice(-50);
  const ratios = recentSamples
    .filter((sample) => sample.estimateSeconds > 0)
    .map((sample) => sample.actualSeconds / sample.estimateSeconds);
  if (ratios.length === 0) {
    return 1;
  }
  return median(ratios);
}

/**
 * Estimates one job's run time in whole seconds: the bench number
 * scaled by input duration, corrected by history.
 *
 * @param input - Bench facts and this job's input duration.
 * @returns The estimated run time in seconds.
 * @throws {Error} With CR-E9602 in the message when any bench fact is
 *   negative or non-finite, or the bench input duration is not
 *   positive (a bench file the scheduler cannot scale). NaN fails the
 *   finite check where a plain `<= 0` comparison would let it through
 *   and silently produce a NaN estimate.
 */
export function estimateJobSeconds(input: BenchEstimateInput): number {
  if (!Number.isFinite(input.benchInputDurationSeconds) || input.benchInputDurationSeconds <= 0) {
    throwSchedulerConfigError(
      `bench input duration must be positive, got ${String(input.benchInputDurationSeconds)}.`,
    );
  }
  if (!Number.isFinite(input.benchSeconds) || input.benchSeconds < 0) {
    throwSchedulerConfigError(
      `bench seconds must be finite and non-negative, got ${String(input.benchSeconds)}.`,
    );
  }
  if (!Number.isFinite(input.inputDurationSeconds) || input.inputDurationSeconds < 0) {
    throwSchedulerConfigError(
      `input duration must be finite and non-negative, got ${String(input.inputDurationSeconds)}.`,
    );
  }
  const correctionFactor = input.correctionFactor ?? 1;
  if (!Number.isFinite(correctionFactor) || correctionFactor < 0) {
    throwSchedulerConfigError(
      `correction factor must be finite and non-negative, got ${String(correctionFactor)}.`,
    );
  }
  const scaled =
    input.benchSeconds *
    (input.inputDurationSeconds / input.benchInputDurationSeconds) *
    correctionFactor;
  if (!Number.isFinite(scaled)) {
    throwSchedulerConfigError(`estimated job seconds must be finite, got ${String(scaled)}.`);
  }
  return Math.max(Math.round(scaled), 0);
}

/**
 * The ETA of a queued job from the estimates ahead of it: their sum
 * divided by the pool's slots, in whole seconds.
 *
 * @param aheadEstimateSeconds - Estimates of the jobs ahead in the pool.
 * @param slots - The pool's slot count.
 * @returns The estimated wait in seconds.
 * @throws {Error} With CR-E9602 in the message for fewer than one slot.
 */
export function queueEtaSeconds(aheadEstimateSeconds: readonly number[], slots: number): number {
  if (!Number.isInteger(slots) || slots < 1) {
    throwSchedulerConfigError(`pool slots must be a positive whole number, got ${String(slots)}.`);
  }
  const totalAheadSeconds = aheadEstimateSeconds.reduce(
    (sum, estimateSeconds) => sum + estimateSeconds,
    0,
  );
  return Math.round(totalAheadSeconds / slots);
}

/**
 * ETAs for one ordered queue: each job's ETA counts only the jobs
 * ahead of it, so the head of the queue reads 0.
 *
 * @param orderedJobs - Jobs in claim order.
 * @param slots - The pool's slot count.
 * @param estimateForJob - Run-time estimate per job, in seconds.
 * @returns ETA seconds per job id.
 */
export function computeQueueEtas<T extends { id: string }>(
  orderedJobs: readonly T[],
  slots: number,
  estimateForJob: (job: T) => number,
): Map<string, number> {
  const estimatesAhead: number[] = [];
  const etas = new Map<string, number>();
  for (const job of orderedJobs) {
    etas.set(job.id, queueEtaSeconds(estimatesAhead, slots));
    estimatesAhead.push(estimateForJob(job));
  }
  return etas;
}
