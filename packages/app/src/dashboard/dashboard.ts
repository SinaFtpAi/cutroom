import { STATION_NAMES } from '@cutwright/schema';
import type { StationName } from '@cutwright/schema';

import { stationNameLabelKey } from '../edits/edits.js';
import { formatDurationSeconds } from '../inbox/inbox.js';
import { formatNumber, translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

import { translateDashboard } from './messages.js';
import type {
  AgentUsageMetric,
  DashboardReport,
  MetricGroup,
  StationApprovalMetric,
} from './types.js';

/**
 * Pure rules of the Dashboard page (task P13.09, `plan/factory.md`
 * section 10): the per-edit and per-week aggregates the cards show,
 * grouping weekly buckets by project and format, and the language-aware
 * text of each value. Every helper is pure so unit tests pin the
 * behaviour without a browser.
 */

/**
 * The mean of some numbers, or null when the list is empty.
 *
 * @param values - Values to average.
 * @returns The mean, or null.
 */
function meanOf(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  let sum = 0;
  for (const value of values) {
    sum += value;
  }
  return sum / values.length;
}

/**
 * The mean approver minutes per edit, or null with no edits.
 *
 * @param report - The metrics report.
 * @returns The mean minutes, or null.
 */
export function averageApproverMinutes(report: DashboardReport): number | null {
  return meanOf(report.edits.map((edit) => edit.approverActiveMinutes));
}

/**
 * Every station approval row of every bucket.
 *
 * @param report - The metrics report.
 * @returns The station rows in bucket order.
 */
function stationRows(report: DashboardReport): StationApprovalMetric[] {
  return report.buckets.flatMap((bucket) => bucket.stations);
}

/**
 * The first-pass approval rate over every approved station in the
 * report, or null when no station was approved.
 *
 * @param report - The metrics report.
 * @returns The rate from 0 to 1, or null.
 */
export function firstPassRate(report: DashboardReport): number | null {
  const rows = stationRows(report);
  const approvals = rows.reduce((sum, row) => sum + row.approvals, 0);
  if (approvals === 0) {
    return null;
  }
  const firstPass = rows.reduce((sum, row) => sum + row.firstPassApprovals, 0);
  return firstPass / approvals;
}

/**
 * The mean revision rounds per approved station, or null when no station
 * was approved.
 *
 * @param report - The metrics report.
 * @returns The mean rounds, or null.
 */
export function averageRevisionRounds(report: DashboardReport): number | null {
  const rows = stationRows(report);
  const approvals = rows.reduce((sum, row) => sum + row.approvals, 0);
  if (approvals === 0) {
    return null;
  }
  const rounds = rows.reduce((sum, row) => sum + row.revisionRounds, 0);
  return rounds / approvals;
}

/**
 * The mean completed edits per week, or null with no weeks.
 *
 * @param report - The metrics report.
 * @returns The mean edits per week, or null.
 */
export function reelsPerWeek(report: DashboardReport): number | null {
  if (report.buckets.length === 0) {
    return null;
  }
  const weeks = new Set(report.buckets.map((bucket) => bucket.weekStart));
  const completed = report.buckets.reduce((sum, bucket) => sum + bucket.editsCompleted, 0);
  return completed / weeks.size;
}

/**
 * The mean upload-to-final time of the edits completed in the report,
 * weighted by each week's completed edit count, or null when no edit
 * finished.
 *
 * @param report - The metrics report.
 * @returns The mean seconds, or null.
 */
export function averageUploadToFinalSeconds(report: DashboardReport): number | null {
  let weightedSeconds = 0;
  let weight = 0;
  for (const bucket of report.buckets) {
    if (bucket.averageUploadToFinalSeconds === null || bucket.editsCompleted === 0) {
      continue;
    }
    weightedSeconds += bucket.averageUploadToFinalSeconds * bucket.editsCompleted;
    weight += bucket.editsCompleted;
  }
  return weight === 0 ? null : weightedSeconds / weight;
}

/**
 * Groups weekly buckets by project and format. Groups sort by project id
 * then format id; each group's buckets list the newest week first.
 *
 * @param report - The metrics report.
 * @returns The groups.
 */
export function groupMetricBuckets(report: DashboardReport): MetricGroup[] {
  const byKey = new Map<string, MetricGroup>();
  for (const bucket of report.buckets) {
    const key = `${bucket.projectId}\u0000${bucket.formatId}`;
    const group = byKey.get(key);
    if (group === undefined) {
      byKey.set(key, {
        projectId: bucket.projectId,
        formatId: bucket.formatId,
        buckets: [bucket],
      });
    } else {
      group.buckets.push(bucket);
    }
  }
  return [...byKey.values()]
    .map((group) => ({
      ...group,
      buckets: [...group.buckets].sort((left, right) =>
        left.weekStart < right.weekStart ? 1 : left.weekStart > right.weekStart ? -1 : 0,
      ),
    }))
    .sort((left, right) => {
      if (left.projectId !== right.projectId) {
        return left.projectId < right.projectId ? -1 : 1;
      }
      return left.formatId < right.formatId ? -1 : left.formatId > right.formatId ? 1 : 0;
    });
}

/**
 * Whether the report carries any edit, bucket or legacy metric to show.
 *
 * @param report - The metrics report.
 * @returns True when the dashboard has data.
 */
export function hasDashboardData(report: DashboardReport): boolean {
  return (
    report.edits.length > 0 ||
    report.buckets.length > 0 ||
    Object.keys(report.legacyMetrics).length > 0
  );
}

/**
 * One rate as a whole percent in the language's digits.
 *
 * @param rate - Rate from 0 to 1, or null.
 * @param language - The language to write in.
 * @returns The percent text, or null.
 */
export function formatPercent(rate: number | null, language: AppLanguage): string | null {
  if (rate === null) {
    return null;
  }
  return translateDashboard(language, 'dashboard.percent', {
    value: formatNumber(Math.round(rate * 100), language),
  });
}

/**
 * One minute value with up to two decimals.
 *
 * @param minutes - Minutes, or null.
 * @param language - The language to write in.
 * @returns The minutes text, or null.
 */
export function formatMinutesValue(minutes: number | null, language: AppLanguage): string | null {
  if (minutes === null) {
    return null;
  }
  return translateDashboard(language, 'dashboard.minutesValue', {
    value: formatNumber(Number(minutes.toFixed(2)), language),
  });
}

/**
 * One rounds value with one decimal.
 *
 * @param rounds - Rounds, or null.
 * @param language - The language to write in.
 * @returns The rounds text, or null.
 */
export function formatRoundsValue(rounds: number | null, language: AppLanguage): string | null {
  if (rounds === null) {
    return null;
  }
  return translateDashboard(language, 'dashboard.roundsValue', {
    value: formatNumber(Number(rounds.toFixed(1)), language),
  });
}

/**
 * One reels-per-week value with one decimal.
 *
 * @param reels - Reels per week, or null.
 * @param language - The language to write in.
 * @returns The reels text, or null.
 */
export function formatReelsValue(reels: number | null, language: AppLanguage): string | null {
  if (reels === null) {
    return null;
  }
  return translateDashboard(language, 'dashboard.reelsValue', {
    value: formatNumber(Number(reels.toFixed(1)), language),
  });
}

/**
 * One failed-runs-per-100 value with one decimal.
 *
 * @param failedRuns - Failed runs per 100, or null.
 * @param language - The language to write in.
 * @returns The failed-runs text, or null.
 */
export function formatFailedRunsValue(
  failedRuns: number | null,
  language: AppLanguage,
): string | null {
  if (failedRuns === null) {
    return null;
  }
  return translateDashboard(language, 'dashboard.failedRunsValue', {
    value: formatNumber(Number(failedRuns.toFixed(1)), language),
  });
}

/**
 * One agent usage value as runs and total tokens.
 *
 * @param usage - Usage, or null.
 * @param language - The language to write in.
 * @returns The usage text, or null.
 */
export function formatAgentUsageValue(
  usage: AgentUsageMetric | null,
  language: AppLanguage,
): string | null {
  if (usage === null) {
    return null;
  }
  return translateDashboard(language, 'dashboard.agentUsageValue', {
    runs: formatNumber(usage.runs, language),
    tokens: formatNumber(usage.tokensIn + usage.tokensOut, language),
  });
}

/**
 * One duration in the language's words.
 *
 * @param seconds - Duration in seconds, or null.
 * @param language - The language to write in.
 * @returns The duration text, or null.
 */
export function formatDurationValue(seconds: number | null, language: AppLanguage): string | null {
  return seconds === null ? null : formatDurationSeconds(seconds, language);
}

/**
 * The display label of one station name, falling back to the raw value
 * for a station a newer server knows.
 *
 * @param station - The station name.
 * @param language - The language to write in.
 * @returns The station label.
 */
export function stationLabel(station: string, language: AppLanguage): string {
  return (STATION_NAMES as readonly string[]).includes(station)
    ? translate(language, stationNameLabelKey(station as StationName))
    : station;
}

/**
 * One station approval row as words: station, first-pass rate and mean
 * rounds.
 *
 * @param metric - The station row.
 * @param language - The language to write in.
 * @returns The line text.
 */
export function formatStationLine(metric: StationApprovalMetric, language: AppLanguage): string {
  const rate = formatPercent(metric.firstPassApprovalRate, language) ?? '';
  const rounds = formatRoundsValue(metric.averageRevisionRounds, language) ?? '';
  return translateDashboard(language, 'dashboard.stationLine', {
    station: stationLabel(metric.station, language),
    rate,
    rounds,
  });
}

/**
 * One agent account row as words: account, runs and total tokens.
 *
 * @param account - The account usage row.
 * @param language - The language to write in.
 * @returns The line text.
 */
export function formatAgentAccountLine(
  account: AgentUsageMetric['byAccount'][number],
  language: AppLanguage,
): string {
  return translateDashboard(language, 'dashboard.agentAccountLine', {
    account: account.account,
    runs: formatNumber(account.runs, language),
    tokens: formatNumber(account.tokensIn + account.tokensOut, language),
  });
}

/**
 * The display name of one project, falling back to its id.
 *
 * @param projectId - The project id.
 * @param names - Optional id-to-name map.
 * @returns The display name.
 */
export function projectName(
  projectId: string,
  names: Readonly<Record<string, string>> | undefined,
): string {
  return names?.[projectId] ?? projectId;
}

/**
 * The display name of one format, falling back to its id.
 *
 * @param formatId - The format id.
 * @param names - Optional id-to-name map.
 * @returns The display name.
 */
export function formatName(
  formatId: string,
  names: Readonly<Record<string, string>> | undefined,
): string {
  return names?.[formatId] ?? formatId;
}

/**
 * The heading of one project and format group.
 *
 * @param group - The metric group.
 * @param projectNames - Optional project id-to-name map.
 * @param formatNames - Optional format id-to-name map.
 * @param language - The language to write in.
 * @returns The heading text.
 */
export function metricGroupHeading(
  group: MetricGroup,
  projectNames: Readonly<Record<string, string>> | undefined,
  formatNames: Readonly<Record<string, string>> | undefined,
  language: AppLanguage,
): string {
  return translateDashboard(language, 'dashboard.groupHeading', {
    project: projectName(group.projectId, projectNames),
    format: formatName(group.formatId, formatNames),
  });
}
