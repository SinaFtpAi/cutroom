import { describe, expect, it } from 'vitest';

import {
  computeQueueEtas,
  estimateCorrectionFactor,
  estimateJobSeconds,
  median,
  queueEtaSeconds,
} from '../src/index.js';

/**
 * ETA tests for the scheduler (P9.04, section 13): a job estimate is the
 * bench number scaled by input duration and corrected by the median
 * actual/estimate ratio of the last 50 runs of its kind; a queued job's
 * ETA is the sum of the estimates ahead of it divided by the slots.
 */
describe('median', () => {
  it('returns the middle value for odd and even counts', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBe(0);
  });
});

describe('estimateCorrectionFactor', () => {
  it('is the median actual/estimate ratio and defaults to 1 without history', () => {
    expect(estimateCorrectionFactor([])).toBe(1);
    expect(
      estimateCorrectionFactor([
        { estimateSeconds: 10, actualSeconds: 12 },
        { estimateSeconds: 10, actualSeconds: 4 },
        { estimateSeconds: 20, actualSeconds: 30 },
      ]),
    ).toBe(1.2);
  });

  it('uses only the last 50 runs and ignores zero estimates', () => {
    const samples = [
      { estimateSeconds: 10, actualSeconds: 100 },
      ...Array.from({ length: 50 }, () => ({ estimateSeconds: 10, actualSeconds: 11 })),
      { estimateSeconds: 0, actualSeconds: 999 },
    ];
    expect(estimateCorrectionFactor(samples)).toBe(1.1);
  });
});

describe('estimateJobSeconds', () => {
  it('scales the bench number by input duration and applies the correction', () => {
    // Bench: 20s for a 60s input. This job: 180s input, correction 1.2.
    expect(
      estimateJobSeconds({
        benchSeconds: 20,
        benchInputDurationSeconds: 60,
        inputDurationSeconds: 180,
        correctionFactor: 1.2,
      }),
    ).toBe(72);
  });

  it('rejects a non-positive bench input duration with CR-E9602', () => {
    expect(() =>
      estimateJobSeconds({
        benchSeconds: 20,
        benchInputDurationSeconds: 0,
        inputDurationSeconds: 180,
      }),
    ).toThrowError(/CR-E9602|Scheduler configuration/);
  });

  it('rejects negative or non-finite bench seconds, durations and correction with CR-E9602', () => {
    const valid = {
      benchSeconds: 20,
      benchInputDurationSeconds: 60,
      inputDurationSeconds: 180,
      correctionFactor: 1.2,
    } as const;
    for (const invalid of [
      { ...valid, benchSeconds: -1 },
      { ...valid, benchSeconds: Number.NaN },
      { ...valid, benchSeconds: Number.POSITIVE_INFINITY },
      { ...valid, benchInputDurationSeconds: -60 },
      { ...valid, benchInputDurationSeconds: Number.NaN },
      { ...valid, benchInputDurationSeconds: Number.POSITIVE_INFINITY },
      { ...valid, inputDurationSeconds: -1 },
      { ...valid, inputDurationSeconds: Number.NaN },
      { ...valid, inputDurationSeconds: Number.POSITIVE_INFINITY },
      { ...valid, correctionFactor: -0.5 },
      { ...valid, correctionFactor: Number.NaN },
      { ...valid, correctionFactor: Number.POSITIVE_INFINITY },
    ]) {
      expect(() => estimateJobSeconds(invalid)).toThrowError(/CR-E9602|Scheduler configuration/);
    }
    // Zero is a valid duration and bench reading: the estimate is 0.
    expect(estimateJobSeconds({ ...valid, benchSeconds: 0 })).toBe(0);
    expect(estimateJobSeconds({ ...valid, inputDurationSeconds: 0 })).toBe(0);
  });
});

describe('queue ETA', () => {
  it('is the sum of estimates ahead divided by slots', () => {
    expect(queueEtaSeconds([10, 20, 30], 3)).toBe(20);
    expect(queueEtaSeconds([], 2)).toBe(0);
    expect(queueEtaSeconds([10], 2)).toBe(5);
    expect(() => queueEtaSeconds([10], 0)).toThrowError(/CR-E9602|Scheduler configuration/);
  });

  it('gives each queued job the ETA of the jobs ahead of it', () => {
    const jobs = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
    const etas = computeQueueEtas(jobs, 2, () => 12);
    expect(etas.get('a')).toBe(0);
    expect(etas.get('b')).toBe(6);
    expect(etas.get('c')).toBe(12);
    expect(etas.get('d')).toBe(18);
  });

  it('predicts a replayed log within 25 percent', () => {
    // Replayed log: kind `transcribe` really runs 1.2x its bench estimate.
    const samples = Array.from({ length: 50 }, () => ({
      estimateSeconds: 10,
      actualSeconds: 12,
    }));
    const correction = estimateCorrectionFactor(samples);
    const slots = 2;
    const aheadCount = 10;
    const estimateOf = (): number =>
      estimateJobSeconds({
        benchSeconds: 10,
        benchInputDurationSeconds: 60,
        inputDurationSeconds: 60,
        correctionFactor: correction,
      });

    // Discrete-event replay: `slots` workers run the ahead jobs (12s
    // each, in order), then the target job starts.
    const workerFreeAt = Array.from({ length: slots }, () => 0);
    for (let index = 0; index < aheadCount; index += 1) {
      const earliestWorker = workerFreeAt.indexOf(Math.min(...workerFreeAt));
      workerFreeAt[earliestWorker] = (workerFreeAt[earliestWorker] ?? 0) + 12;
    }
    const actualWaitSeconds = Math.min(...workerFreeAt);

    const aheadJobs = Array.from({ length: aheadCount }, (_item, index) => ({
      id: `ahead-${String(index)}`,
    }));
    const etas = computeQueueEtas([...aheadJobs, { id: 'target' }], slots, estimateOf);
    const predicted = etas.get('target') ?? -1;
    expect(actualWaitSeconds).toBe(60);
    expect(Math.abs(predicted - actualWaitSeconds) / actualWaitSeconds).toBeLessThanOrEqual(0.25);
  });
});
