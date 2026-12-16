import { describe, expect, it } from 'vitest';

import {
  UNMATCHED_CUT_PENALTY_FRAMES,
  captionEditDistance,
  compareReplayEvals,
  cutFramesOff,
  takeAgreement,
} from '../src/replay/index.js';
import type { ProposalEvalRow, ReplayDraft } from '../src/replay/index.js';

/**
 * Builds one draft skeleton for metric tests.
 *
 * @param overrides - Fields to replace on the empty draft.
 * @returns The draft.
 */
function draft(overrides: Partial<ReplayDraft> = {}): ReplayDraft {
  return {
    cutFrames: [],
    captions: [],
    takePicks: [],
    ...overrides,
  };
}

/**
 * Builds one proposal evaluation row.
 *
 * @param metric - Metric name.
 * @param baseline - Baseline number, or null.
 * @param candidate - Candidate number, or null.
 * @param judgePreference - Judge preference, or null.
 * @returns The evaluation row.
 */
function evalRow(
  metric: ProposalEvalRow['metric'],
  baseline: number | null,
  candidate: number | null,
  judgePreference: ProposalEvalRow['judgePreference'] = null,
): ProposalEvalRow {
  return {
    id: `eval-${metric}`,
    proposalId: 'proposal-1',
    editId: 'edit-1',
    station: 'captions',
    metric,
    baseline,
    candidate,
    judgePreference,
  };
}

describe('replay metrics: cut frames off', () => {
  it('counts zero for identical cuts regardless of input order', () => {
    const approved = draft({ cutFrames: [90, 210, 360] });
    expect(cutFramesOff(draft({ cutFrames: [90, 210, 360] }), approved)).toBe(0);
    expect(cutFramesOff(draft({ cutFrames: [360, 90, 210] }), approved)).toBe(0);
    expect(cutFramesOff(draft(), draft())).toBe(0);
  });

  it('sums the absolute frame drift of shifted cuts', () => {
    const approved = draft({ cutFrames: [90, 210, 360] });
    expect(cutFramesOff(draft({ cutFrames: [92, 210, 365] }), approved)).toBe(7);
  });

  it('charges the unmatched-cut penalty for missing or extra cuts', () => {
    const approved = draft({ cutFrames: [90, 210] });
    expect(cutFramesOff(draft({ cutFrames: [90, 150, 210] }), approved)).toBe(
      UNMATCHED_CUT_PENALTY_FRAMES,
    );
    expect(cutFramesOff(draft({ cutFrames: [90] }), approved)).toBe(UNMATCHED_CUT_PENALTY_FRAMES);
    expect(cutFramesOff(draft(), approved)).toBe(UNMATCHED_CUT_PENALTY_FRAMES * 2);
  });
});

describe('replay metrics: caption edit distance', () => {
  it('counts zero for identical captions, including Persian text', () => {
    const approved = draft({
      captions: [
        { id: 'L01', text: 'شماره را قرمز کن' },
        { id: 'L02', text: 'Second caption' },
      ],
    });
    expect(captionEditDistance(approved, approved)).toBe(0);
  });

  it('sums character edit distances per caption line and handles Persian code points', () => {
    const approved = draft({
      captions: [
        { id: 'L01', text: 'شماره ۱۲' },
        { id: 'L02', text: 'Second caption' },
      ],
    });
    const changed = draft({
      captions: [
        { id: 'L01', text: 'شماره ۱۳' },
        { id: 'L02', text: 'Second caption?' },
      ],
    });
    expect(captionEditDistance(changed, approved)).toBe(2);
  });

  it('charges the full text length for missing or extra caption lines', () => {
    const approved = draft({
      captions: [
        { id: 'L01', text: 'First' },
        { id: 'L02', text: 'Second' },
      ],
    });
    expect(captionEditDistance(draft({ captions: [{ id: 'L01', text: 'First' }] }), approved)).toBe(
      'Second'.length,
    );
    expect(
      captionEditDistance(
        draft({
          captions: [
            { id: 'L01', text: 'First' },
            { id: 'L02', text: 'Second' },
            { id: 'L03', text: 'Extra' },
          ],
        }),
        approved,
      ),
    ).toBe('Extra'.length);
  });
});

describe('replay metrics: take agreement', () => {
  it('returns one when the picks match or both are empty', () => {
    const approved = draft({
      takePicks: [
        { lineId: 'L01', takeId: 't1' },
        { lineId: 'L02', takeId: 't2' },
      ],
    });
    expect(takeAgreement(approved, approved)).toBe(1);
    expect(takeAgreement(draft(), draft())).toBe(1);
  });

  it('measures agreed picks over the union of lines, penalizing wrong, missing and extra picks', () => {
    const approved = draft({
      takePicks: [
        { lineId: 'L01', takeId: 't1' },
        { lineId: 'L02', takeId: 't2' },
      ],
    });
    expect(
      takeAgreement(
        draft({
          takePicks: [
            { lineId: 'L01', takeId: 't1' },
            { lineId: 'L02', takeId: 't9' },
          ],
        }),
        approved,
      ),
    ).toBe(0.5);
    expect(takeAgreement(draft({ takePicks: [{ lineId: 'L01', takeId: 't1' }] }), approved)).toBe(
      0.5,
    );
    expect(
      takeAgreement(
        draft({
          takePicks: [
            { lineId: 'L01', takeId: 't1' },
            { lineId: 'L02', takeId: 't2' },
            { lineId: 'L03', takeId: 't3' },
          ],
        }),
        approved,
      ),
    ).toBeCloseTo(2 / 3);
    expect(takeAgreement(draft({ takePicks: [{ lineId: 'L01', takeId: 't1' }] }), draft())).toBe(0);
  });
});

describe('replay metric comparison', () => {
  it('marks a candidate better than baseline on every metric when all four improve', () => {
    const rows = [
      evalRow('cut-frames-off', 22, 0),
      evalRow('caption-edit-distance', 9, 0),
      evalRow('take-agreement', 0.5, 1),
      evalRow('judge-preference', null, null, 'candidate'),
    ];
    const comparison = compareReplayEvals(rows);
    expect(comparison.metrics).toEqual([
      {
        metric: 'cut-frames-off',
        direction: 'lower-is-better',
        baseline: 22,
        candidate: 0,
        verdict: 'better',
      },
      {
        metric: 'caption-edit-distance',
        direction: 'lower-is-better',
        baseline: 9,
        candidate: 0,
        verdict: 'better',
      },
      {
        metric: 'take-agreement',
        direction: 'higher-is-better',
        baseline: 0.5,
        candidate: 1,
        verdict: 'better',
      },
      {
        metric: 'judge-preference',
        direction: 'higher-is-better',
        baseline: 0,
        candidate: 1,
        verdict: 'better',
      },
    ]);
    expect(comparison.candidateBetterOnEveryMetric).toBe(true);
    expect(comparison.candidateWorseOnEveryMetric).toBe(false);
  });

  it('marks a candidate worse than baseline on every metric when all four worsen', () => {
    const rows = [
      evalRow('cut-frames-off', 0, 60),
      evalRow('caption-edit-distance', 0, 25),
      evalRow('take-agreement', 1, 0),
      evalRow('judge-preference', null, null, 'baseline'),
    ];
    const comparison = compareReplayEvals(rows);
    expect(comparison.metrics.map((metric) => metric.verdict)).toEqual([
      'worse',
      'worse',
      'worse',
      'worse',
    ]);
    expect(comparison.candidateBetterOnEveryMetric).toBe(false);
    expect(comparison.candidateWorseOnEveryMetric).toBe(true);
  });

  it('reports ties and missing metrics without claiming an improvement', () => {
    const tied = compareReplayEvals([
      evalRow('cut-frames-off', 5, 5),
      evalRow('caption-edit-distance', 4, 4),
      evalRow('take-agreement', 0.5, 0.5),
      evalRow('judge-preference', null, null, 'tie'),
    ]);
    expect(tied.metrics.every((metric) => metric.verdict === 'tie')).toBe(true);
    expect(tied.candidateBetterOnEveryMetric).toBe(false);
    expect(tied.candidateWorseOnEveryMetric).toBe(false);

    const missingJudge = compareReplayEvals([
      evalRow('cut-frames-off', 22, 0),
      evalRow('caption-edit-distance', 9, 0),
      evalRow('take-agreement', 0.5, 1),
    ]);
    expect(missingJudge.metrics[3]).toEqual({
      metric: 'judge-preference',
      direction: 'higher-is-better',
      baseline: 0,
      candidate: 0,
      verdict: 'tie',
    });
    expect(missingJudge.candidateBetterOnEveryMetric).toBe(false);
  });
});
