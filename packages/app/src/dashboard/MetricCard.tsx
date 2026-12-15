/**
 * One dashboard metric card (task P13.09): the localized value above its
 * label. The value keeps the UI direction so Persian numbers and words
 * read in the right order (constitution C8); only ids and Latin values
 * elsewhere on the page are isolated islands.
 */

/**
 * Props of {@link MetricCard}.
 */
export interface MetricCardProps {
  /** Stable metric key exposed for tests and selectors. */
  metric: string;
  /** The localized value text, or null when the API did not report it. */
  value: string | null;
  /** The localized label text. */
  label: string;
  /** The localized empty-value text shown instead of null. */
  empty: string;
}

/**
 * Renders one metric card with its value and label.
 *
 * @param props - Metric key, value, label and empty text.
 * @returns The card.
 */
export function MetricCard(props: MetricCardProps) {
  return (
    <div className="dashboard-card" data-testid="metric-card" data-metric={props.metric}>
      <p className="dashboard-value">{props.value ?? props.empty}</p>
      <p className="dashboard-label">{props.label}</p>
    </div>
  );
}
