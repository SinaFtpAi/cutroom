import type { AppLanguage } from '../i18n/messages.js';

import { aggregateProgress } from './progress.js';
import { ProgressBar } from './ProgressBar.js';
import type { ProgressSnapshot } from './types.js';

/**
 * The one-bar summaries (task P10.11): a bar on the station
 * being drafted in the station strip, and one bar for the whole
 * line on the edit card. Both aggregate the snapshots they own
 * and render nothing while there is nothing to show, so a
 * finished line never carries a stale bar.
 */

/**
 * Props of {@link StationProgressBar}.
 */
export interface StationProgressBarProps {
  /** The interface language. */
  language: AppLanguage;
  /** The station name shown before the bar. */
  label: string;
  /** The station whose snapshots the bar aggregates. */
  stationId: string;
  /** Every known snapshot; the bar keeps its station's. */
  snapshots: readonly ProgressSnapshot[];
}

/**
 * Props of {@link EditProgressBar}.
 */
export interface EditProgressBarProps {
  /** The interface language. */
  language: AppLanguage;
  /** The edit title shown before the bar. */
  label: string;
  /** The edit whose snapshots the bar aggregates. */
  editId: string;
  /** Every known snapshot; the bar keeps its edit's. */
  snapshots: readonly ProgressSnapshot[];
}

/**
 * What one aggregate bar shows: the summed counts when the
 * snapshots shared a unit, else the percent alone in the bar's
 * percent-only mode (no invented counts), else nothing (an
 * indeterminate bar).
 *
 * @param aggregate - The aggregate to show.
 * @returns The counts or percent to pass to the bar.
 */
function aggregateBarValues(aggregate: {
  done: number | null;
  total: number | null;
  percent: number | null;
}): { done: number | null; total: number | null; percent: number | null } {
  if (aggregate.done !== null && aggregate.total !== null) {
    return { done: aggregate.done, total: aggregate.total, percent: null };
  }
  return { done: null, total: null, percent: aggregate.percent };
}

/**
 * The station strip bar of one station.
 *
 * @param props - Language, label, station and snapshots.
 * @returns The bar, or null when the station has no snapshots.
 */
export function StationProgressBar(props: StationProgressBarProps) {
  const aggregate = aggregateProgress(
    props.snapshots.filter((snapshot) => snapshot.stationId === props.stationId),
  );
  if (aggregate === null) {
    return null;
  }
  const counts = aggregateBarValues(aggregate);
  return (
    <ProgressBar
      testId="station-progress"
      label={props.label}
      language={props.language}
      state={aggregate.state}
      done={counts.done}
      total={counts.total}
      percent={counts.percent}
      unit={aggregate.unit}
      etaSeconds={null}
    />
  );
}

/**
 * The edit card bar of one edit, over the whole line.
 *
 * @param props - Language, label, edit and snapshots.
 * @returns The bar, or null when the edit has no snapshots.
 */
export function EditProgressBar(props: EditProgressBarProps) {
  const aggregate = aggregateProgress(
    props.snapshots.filter((snapshot) => snapshot.editId === props.editId),
  );
  if (aggregate === null) {
    return null;
  }
  const counts = aggregateBarValues(aggregate);
  return (
    <ProgressBar
      testId="edit-progress"
      label={props.label}
      language={props.language}
      state={aggregate.state}
      done={counts.done}
      total={counts.total}
      percent={counts.percent}
      unit={aggregate.unit}
      etaSeconds={null}
    />
  );
}
