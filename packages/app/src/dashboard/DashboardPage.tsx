import { useEffect, useState } from 'react';

import type { DisplayFinding } from '../api/findings.js';
import { FindingList, displayFindingsForError } from '../app/findings-view.js';
import { formatNumber, translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

import './dashboard.css';

import type { DashboardApi } from './api.js';
import {
  averageApproverMinutes,
  averageRevisionRounds,
  averageUploadToFinalSeconds,
  firstPassRate,
  formatAgentAccountLine,
  formatAgentUsageValue,
  formatDurationValue,
  formatFailedRunsValue,
  formatMinutesValue,
  formatPercent,
  formatReelsValue,
  formatRoundsValue,
  formatStationLine,
  groupMetricBuckets,
  hasDashboardData,
  metricGroupHeading,
  reelsPerWeek,
} from './dashboard.js';
import { translateDashboard } from './messages.js';
import type { DashboardMessageKey } from './messages.js';
import type { DashboardReport, MetricBucket } from './types.js';

/**
 * The Dashboard page (task P13.09, `plan/factory.md` section 10 and
 * design spec section 11): the owner measures as cards, then weekly
 * buckets per project and format with their per-station rows and agent
 * usage per account. A metric the API does not carry shows its empty
 * value; the page never invents a number.
 */

/**
 * Props of {@link DashboardPage}.
 */
export interface DashboardPageProps {
  /** The metrics API the page loads through. */
  api: DashboardApi;
  /** The interface language. */
  language: AppLanguage;
  /** Preloaded report for first paint (tests and static render). */
  initialMetrics?: DashboardReport | undefined;
  /** Project id to display name, when the caller has it. */
  projectNames?: Readonly<Record<string, string>> | undefined;
  /** Format id to display name, when the caller has it. */
  formatNames?: Readonly<Record<string, string>> | undefined;
}

/**
 * The first-pass rate of one bucket's station rows, or null when the
 * bucket approved no station.
 *
 * @param bucket - The bucket to read.
 * @returns The rate from 0 to 1, or null.
 */
function bucketFirstPassRate(bucket: MetricBucket): number | null {
  const approvals = bucket.stations.reduce((sum, station) => sum + station.approvals, 0);
  if (approvals === 0) {
    return null;
  }
  return bucket.stations.reduce((sum, station) => sum + station.firstPassApprovals, 0) / approvals;
}

/**
 * The mean revision rounds of one bucket's station rows, or null.
 *
 * @param bucket - The bucket to read.
 * @returns The mean rounds, or null.
 */
function bucketRevisionRounds(bucket: MetricBucket): number | null {
  const approvals = bucket.stations.reduce((sum, station) => sum + station.approvals, 0);
  if (approvals === 0) {
    return null;
  }
  return bucket.stations.reduce((sum, station) => sum + station.revisionRounds, 0) / approvals;
}

/**
 * One metric card.
 *
 * @param props - Card key, value text, label text and empty text.
 * @returns The card.
 */
function MetricCard(props: { metric: string; value: string | null; label: string; empty: string }) {
  return (
    <div className="dashboard-card" data-testid="metric-card" data-metric={props.metric}>
      <p className="dashboard-value" dir="ltr">
        {props.value ?? props.empty}
      </p>
      <p className="dashboard-label">{props.label}</p>
    </div>
  );
}

/**
 * The Dashboard page: loading, a failure with retry, the empty state, or
 * the cards and weekly groups.
 *
 * @param props - API, language, preloaded report and optional names.
 * @returns The Dashboard page.
 */
export function DashboardPage(props: DashboardPageProps) {
  const { api, language, projectNames, formatNames } = props;
  const t = (key: Parameters<typeof translate>[1]): string => translate(language, key);
  const td = (key: DashboardMessageKey, slots?: Readonly<Record<string, string>>): string =>
    translateDashboard(language, key, slots);
  const [report, setReport] = useState<DashboardReport | undefined>(props.initialMetrics);
  const [loaded, setLoaded] = useState(props.initialMetrics !== undefined);
  const [loadFailed, setLoadFailed] = useState(false);
  const [findings, setFindings] = useState<DisplayFinding[]>([]);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void api
      .listMetrics()
      .then((loadedReport) => {
        if (cancelled) {
          return;
        }
        setReport(loadedReport);
        setLoaded(true);
        setLoadFailed(false);
        setFindings([]);
      })
      .catch((caught: unknown) => {
        if (cancelled) {
          return;
        }
        setLoadFailed(true);
        setFindings(
          displayFindingsForError(
            caught,
            language,
            'error.requestFailed.message',
            'error.requestFailed.hint',
          ),
        );
      });
    return () => {
      cancelled = true;
    };
  }, [api, attempt, language]);

  if (loadFailed) {
    return (
      <section>
        <h1>{td('dashboard.title')}</h1>
        <FindingList findings={findings} />
        <div data-testid="dashboard-error">
          <h2>{td('dashboard.loadFailedTitle')}</h2>
          <button
            type="button"
            data-testid="dashboard-retry"
            onClick={() => {
              setAttempt((count) => count + 1);
            }}
          >
            {t('common.retry')}
          </button>
        </div>
      </section>
    );
  }
  if (!loaded || report === undefined) {
    return (
      <section>
        <h1>{td('dashboard.title')}</h1>
        <p role="status">{t('common.loading')}</p>
      </section>
    );
  }

  if (!hasDashboardData(report)) {
    return (
      <section data-testid="dashboard-page">
        <h1>{td('dashboard.title')}</h1>
        <p className="dashboard-subtitle">{td('dashboard.subtitle')}</p>
        <FindingList findings={findings} />
        <div className="dashboard-card" data-testid="dashboard-empty">
          <h2>{td('dashboard.emptyTitle')}</h2>
          <p>{td('dashboard.emptyBody')}</p>
        </div>
      </section>
    );
  }

  const approvalsRate = firstPassRate(report);
  const revisionRounds = averageRevisionRounds(report);
  const reels = reelsPerWeek(report);
  const uploadToFinal = averageUploadToFinalSeconds(report);
  const groups = groupMetricBuckets(report);

  return (
    <section data-testid="dashboard-page">
      <h1>{td('dashboard.title')}</h1>
      <p className="dashboard-subtitle">{td('dashboard.subtitle')}</p>
      <FindingList findings={findings} />
      {report.generatedAt === null ? null : (
        <p className="dashboard-meta" data-testid="dashboard-generated">
          {td('dashboard.generatedAt', { date: report.generatedAt })}
        </p>
      )}
      <div className="dashboard-grid">
        <MetricCard
          metric="approverMinutes"
          value={formatMinutesValue(averageApproverMinutes(report), language)}
          label={td('dashboard.approverMinutes')}
          empty={td('dashboard.noValue')}
        />
        <MetricCard
          metric="firstPass"
          value={formatPercent(approvalsRate, language)}
          label={td('dashboard.firstPass')}
          empty={td('dashboard.noValue')}
        />
        <MetricCard
          metric="revisionRounds"
          value={formatRoundsValue(revisionRounds, language)}
          label={td('dashboard.revisionRounds')}
          empty={td('dashboard.noValue')}
        />
        <MetricCard
          metric="reelsPerWeek"
          value={formatReelsValue(reels, language)}
          label={td('dashboard.reelsPerWeek')}
          empty={td('dashboard.noValue')}
        />
        <MetricCard
          metric="uploadToFinal"
          value={formatDurationValue(uploadToFinal, language)}
          label={td('dashboard.uploadToFinal')}
          empty={td('dashboard.noValue')}
        />
        <MetricCard
          metric="openIssues"
          value={
            report.engineHealth === null
              ? null
              : formatNumber(report.engineHealth.openIssues, language)
          }
          label={td('dashboard.openIssues')}
          empty={td('dashboard.noValue')}
        />
        <MetricCard
          metric="regressions"
          value={
            report.engineHealth === null
              ? null
              : formatNumber(report.engineHealth.regressions, language)
          }
          label={td('dashboard.regressions')}
          empty={td('dashboard.noValue')}
        />
        <MetricCard
          metric="failedRuns"
          value={formatFailedRunsValue(
            report.engineHealth === null ? null : report.engineHealth.failedRunsPer100Runs,
            language,
          )}
          label={td('dashboard.failedRuns')}
          empty={td('dashboard.noValue')}
        />
        <MetricCard
          metric="judgeAgreement"
          value={formatPercent(
            report.judgeAgreement === null ? null : report.judgeAgreement.rate,
            language,
          )}
          label={td('dashboard.judgeAgreement')}
          empty={td('dashboard.noValue')}
        />
        <MetricCard
          metric="agentUsage"
          value={formatAgentUsageValue(report.agentUsage, language)}
          label={td('dashboard.agentUsage')}
          empty={td('dashboard.noValue')}
        />
      </div>
      {groups.map((group) => (
        <section
          key={`${group.projectId}\u0000${group.formatId}`}
          className="dashboard-group"
          data-testid="metric-group"
          data-project-id={group.projectId}
          data-format-id={group.formatId}
        >
          <h2>{metricGroupHeading(group, projectNames, formatNames, language)}</h2>
          <table className="dashboard-table">
            <thead>
              <tr>
                <th scope="col">{td('dashboard.week')}</th>
                <th scope="col">{td('dashboard.weekApproverMinutes')}</th>
                <th scope="col">{td('dashboard.weekFirstPass')}</th>
                <th scope="col">{td('dashboard.weekRevisionRounds')}</th>
                <th scope="col">{td('dashboard.weekEditsCompleted')}</th>
                <th scope="col">{td('dashboard.weekUploadToFinal')}</th>
                <th scope="col">{td('dashboard.weekOpenIssues')}</th>
                <th scope="col">{td('dashboard.weekJudgeAgreement')}</th>
                <th scope="col">{td('dashboard.weekAgentRuns')}</th>
              </tr>
            </thead>
            <tbody>
              {group.buckets.map((bucket) => (
                <tr
                  key={`${group.projectId}\u0000${group.formatId}\u0000${bucket.weekStart}`}
                  data-testid="metric-bucket"
                  data-week={bucket.weekStart}
                >
                  <th scope="row" className="latin-island">
                    {bucket.weekStart}
                  </th>
                  <td>
                    {formatMinutesValue(bucket.approverActiveMinutes, language) ??
                      td('dashboard.noValue')}
                  </td>
                  <td>
                    {formatPercent(bucketFirstPassRate(bucket), language) ??
                      td('dashboard.noValue')}
                  </td>
                  <td>
                    {formatRoundsValue(bucketRevisionRounds(bucket), language) ??
                      td('dashboard.noValue')}
                  </td>
                  <td>{formatNumber(bucket.editsCompleted, language)}</td>
                  <td>
                    {formatDurationValue(bucket.averageUploadToFinalSeconds, language) ??
                      td('dashboard.noValue')}
                  </td>
                  <td>
                    {bucket.engineHealth === null
                      ? td('dashboard.noValue')
                      : formatNumber(bucket.engineHealth.openIssues, language)}
                  </td>
                  <td>
                    {formatPercent(
                      bucket.judgeAgreement === null ? null : bucket.judgeAgreement.rate,
                      language,
                    ) ?? td('dashboard.noValue')}
                  </td>
                  <td>
                    {bucket.agentUsage === null
                      ? td('dashboard.noValue')
                      : formatNumber(bucket.agentUsage.runs, language)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {group.buckets.map((bucket) => (
            <div key={`stations-${bucket.weekStart}`} className="dashboard-stations">
              <h3>{td('dashboard.stationsTitle')}</h3>
              <ul>
                {bucket.stations.map((station) => (
                  <li key={`${bucket.weekStart}-${station.station}`} data-testid="metric-station">
                    {formatStationLine(station, language)}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </section>
      ))}
      {report.agentUsage === null || report.agentUsage.byAccount.length === 0 ? null : (
        <section className="dashboard-group" data-testid="metric-agent-accounts">
          <h2>{td('dashboard.agentAccountsTitle')}</h2>
          <ul>
            {report.agentUsage.byAccount.map((account) => (
              <li key={account.account} data-testid="metric-agent-account">
                {formatAgentAccountLine(account, language)}
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}
