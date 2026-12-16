import { JUDGE_STATIONS } from './types.js';
import type {
  JudgeAgreementRate,
  JudgeAgreementReport,
  JudgeAgreementSample,
  JudgeStation,
} from './types.js';

/**
 * Judge agreement rates (P13.02; F-131): whether the judge's verdict
 * (clean output versus flagged problems) matched the approver's
 * decision, grouped overall, per format, per station and per format
 * and station pair. The display string is the percentage the dashboard
 * and reports show, or `n/a` when no decision is counted.
 */

/** Mutable counter while grouping agreement samples. */
interface AgreementCounts {
  total: number;
  agreed: number;
}

/**
 * Turns one agreement counter into a rate: the fraction and its shown
 * whole-percentage label. An empty group shows `n/a`.
 *
 * @param counts - Agreed and total decided scores in the group.
 * @returns The immutable rate row.
 */
function rateOf(counts: AgreementCounts | undefined): JudgeAgreementRate {
  const total = counts?.total ?? 0;
  if (total === 0) {
    return { total: 0, agreed: 0, disagreed: 0, rate: null, display: 'n/a' };
  }
  const agreed = counts?.agreed ?? 0;
  const rate = agreed / total;
  return {
    total,
    agreed,
    disagreed: total - agreed,
    rate,
    display: `${String(Math.round(rate * 100))}%`,
  };
}

/**
 * Adds one sample to a mutable counter map entry.
 *
 * @param counts - Counter map keyed by group.
 * @param key - Group key.
 * @param agreed - Whether the judge agreed in this sample.
 */
function countSample<K>(counts: Map<K, AgreementCounts>, key: K, agreed: boolean): void {
  const current = counts.get(key) ?? { total: 0, agreed: 0 };
  current.total += 1;
  if (agreed) {
    current.agreed += 1;
  }
  counts.set(key, current);
}

/**
 * Computes agreement rates from settled past decisions: overall, per
 * format, per station and per format and station pair. Empty groups
 * are absent from the format and station maps; the overall group is
 * always present and shows `n/a` when there is no decided score.
 *
 * @param samples - Settled judge decisions.
 * @returns The agreement report.
 */
export function computeJudgeAgreement(
  samples: readonly JudgeAgreementSample[],
): JudgeAgreementReport {
  const overall: AgreementCounts = { total: 0, agreed: 0 };
  const byFormatCounts = new Map<string, AgreementCounts>();
  const byStationCounts = new Map<JudgeStation, AgreementCounts>();
  const byFormatStationCounts = new Map<string, Map<JudgeStation, AgreementCounts>>();
  for (const sample of samples) {
    overall.total += 1;
    if (sample.agreedWithApprover) {
      overall.agreed += 1;
    }
    countSample(byFormatCounts, sample.formatId, sample.agreedWithApprover);
    countSample(byStationCounts, sample.station, sample.agreedWithApprover);
    const formatStations =
      byFormatStationCounts.get(sample.formatId) ?? new Map<JudgeStation, AgreementCounts>();
    countSample(formatStations, sample.station, sample.agreedWithApprover);
    byFormatStationCounts.set(sample.formatId, formatStations);
  }

  const byFormat: Record<string, JudgeAgreementRate> = {};
  for (const formatId of [...byFormatCounts.keys()].sort()) {
    byFormat[formatId] = rateOf(byFormatCounts.get(formatId));
  }
  const byStation: Partial<Record<JudgeStation, JudgeAgreementRate>> = {};
  for (const station of JUDGE_STATIONS) {
    if (byStationCounts.has(station)) {
      byStation[station] = rateOf(byStationCounts.get(station));
    }
  }
  const byFormatStation: Record<string, Partial<Record<JudgeStation, JudgeAgreementRate>>> = {};
  for (const formatId of [...byFormatStationCounts.keys()].sort()) {
    const pairRates: Partial<Record<JudgeStation, JudgeAgreementRate>> = {};
    const formatStations = byFormatStationCounts.get(formatId);
    for (const station of JUDGE_STATIONS) {
      if (formatStations?.has(station) === true) {
        pairRates[station] = rateOf(formatStations.get(station));
      }
    }
    byFormatStation[formatId] = pairRates;
  }
  return {
    overall: rateOf(overall),
    byFormat,
    byStation,
    byFormatStation,
  };
}
