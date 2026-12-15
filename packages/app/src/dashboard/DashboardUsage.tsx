import type { AppLanguage } from '../i18n/messages.js';

import { formatAgentAccountLine } from './dashboard.js';
import { translateDashboard } from './messages.js';
import type { AgentUsageMetric, EditMetric, MetricBucket } from './types.js';

/**
 * Agent usage surfaces of the Dashboard page (task P13.09,
 * `plan/factory.md` section 10): cost per reel per account, per-week
 * account breakdown and the instance-wide account totals. The client
 * parses each byAccount list, so every level can show who spent what.
 */

/**
 * Props of {@link EditAgentUsageSection}.
 */
export interface EditAgentUsageSectionProps {
  /** Per-edit metric rows carrying each reel's usage by account. */
  edits: readonly EditMetric[];
  /** The interface language. */
  language: AppLanguage;
}

/**
 * The per-reel agent usage section: one entry per edit with its usage
 * lines by account.
 *
 * @param props - Edit rows and language.
 * @returns The section.
 */
export function EditAgentUsageSection(props: EditAgentUsageSectionProps) {
  const { edits, language } = props;
  const td = (key: Parameters<typeof translateDashboard>[1]): string =>
    translateDashboard(language, key);
  return (
    <section className="dashboard-group" data-testid="metric-edit-agent-usage">
      <h2>{td('dashboard.editAgentUsageTitle')}</h2>
      <ul className="dashboard-edit-usage">
        {edits.map((edit) => (
          <li
            key={edit.editId}
            className="dashboard-edit-usage-row"
            data-testid="metric-edit-agent-usage-row"
            data-edit-id={edit.editId}
          >
            <h3>
              <span className="latin-island">{edit.editId}</span>
            </h3>
            {edit.agentUsage.byAccount.length === 0 ? (
              <p className="dashboard-meta">{td('dashboard.noValue')}</p>
            ) : (
              <ul>
                {edit.agentUsage.byAccount.map((account) => (
                  <li key={account.account} data-testid="metric-edit-agent-account">
                    {formatAgentAccountLine(account, language)}
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * Props of {@link AgentAccountsSection}.
 */
export interface AgentAccountsSectionProps {
  /** Instance-wide agent usage, or null when absent. */
  usage: AgentUsageMetric | null;
  /** The interface language. */
  language: AppLanguage;
}

/**
 * The instance-wide agent usage per account section.
 *
 * @param props - Usage totals and language.
 * @returns The section, or null when no account usage is reported.
 */
export function AgentAccountsSection(props: AgentAccountsSectionProps) {
  const { usage, language } = props;
  if (usage === null || usage.byAccount.length === 0) {
    return null;
  }
  const td = (key: Parameters<typeof translateDashboard>[1]): string =>
    translateDashboard(language, key);
  return (
    <section className="dashboard-group" data-testid="metric-agent-accounts">
      <h2>{td('dashboard.agentAccountsTitle')}</h2>
      <ul>
        {usage.byAccount.map((account) => (
          <li key={account.account} data-testid="metric-agent-account">
            {formatAgentAccountLine(account, language)}
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * Props of {@link BucketAgentAccounts}.
 */
export interface BucketAgentAccountsProps {
  /** Weekly bucket whose agent usage is shown. */
  bucket: MetricBucket;
  /** The interface language. */
  language: AppLanguage;
}

/**
 * The per-week agent account breakdown under one bucket's station rows.
 *
 * @param props - Bucket and language.
 * @returns The account list, or null when the week carries none.
 */
export function BucketAgentAccounts(props: BucketAgentAccountsProps) {
  const { bucket, language } = props;
  if (bucket.agentUsage === null || bucket.agentUsage.byAccount.length === 0) {
    return null;
  }
  const td = (key: Parameters<typeof translateDashboard>[1]): string =>
    translateDashboard(language, key);
  return (
    <div className="dashboard-accounts" data-testid="metric-bucket-agent-accounts">
      <h4>{td('dashboard.agentAccountsTitle')}</h4>
      <ul>
        {bucket.agentUsage.byAccount.map((account) => (
          <li key={account.account} data-testid="metric-bucket-agent-account">
            {formatAgentAccountLine(account, language)}
          </li>
        ))}
      </ul>
    </div>
  );
}
