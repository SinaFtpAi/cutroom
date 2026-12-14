import { formatNumber } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';
import { formatDurationSeconds } from '../inbox/inbox.js';

import { translateProgress } from './messages.js';
import { barModelFor, doneOfTotalText, stateLabelKey } from './progress.js';
import type { ProgressSnapshot, ProgressState, ProgressUnit } from './types.js';

/**
 * The one progress bar (task P10.11, `plan/factory.md` section
 * 3.3): determinate with done of total, percent and ETA when the
 * total is known; indeterminate with elapsed time when it is
 * not; the state word always visible. The `aria-label` carries
 * the label, state, percent, done of total and ETA together, so
 * a screen reader announces the same facts the eye sees.
 */

/**
 * Props of {@link ProgressBar}.
 */
export interface ProgressBarProps {
  /** What is progressing, for example a layer name. */
  label: string;
  /** The interface language. */
  language: AppLanguage;
  /** The job life state the bar shows. */
  state: ProgressState;
  /** Units finished, when the server sent them. */
  done?: number | null | undefined;
  /** Units in all, when the server sent them. */
  total?: number | null | undefined;
  /** The unit the counts are in. */
  unit?: ProgressUnit | null | undefined;
  /** Estimated seconds left, when the server sent one. */
  etaSeconds?: number | null | undefined;
  /** Seconds already running, for indeterminate bars. */
  elapsedSeconds?: number | null | undefined;
  /** Test id of the wrapper; defaults to `progress-bar-item`. */
  testId?: string | undefined;
}

/**
 * Builds the snapshot the shared bar model reads, so the
 * determinate and indeterminate rules live in one place.
 *
 * @param props - The bar props.
 * @returns A minimal snapshot carrying the bar facts.
 */
function snapshotForBar(props: ProgressBarProps): ProgressSnapshot {
  return {
    key: 'bar',
    jobId: 'bar',
    editId: null,
    stationId: null,
    node: 'bar',
    stage: 'bar',
    layer: null,
    state: props.state,
    done: props.done ?? null,
    total: props.total ?? null,
    unit: props.unit ?? null,
    rate: null,
    etaSeconds: props.etaSeconds ?? null,
    startedAtMs: 0,
    updatedAtMs: 0,
  };
}

/**
 * One labelled progress bar with its state word and summary.
 *
 * @param props - Label, language, state and counts.
 * @returns The bar.
 */
export function ProgressBar(props: ProgressBarProps) {
  const { label, language, state } = props;
  const snapshot = snapshotForBar(props);
  const model = barModelFor(snapshot, (props.elapsedSeconds ?? 0) * 1000);
  const stateWord = translateProgress(language, stateLabelKey(state));
  const doneText = doneOfTotalText(snapshot, language);
  const eta =
    props.etaSeconds === null || props.etaSeconds === undefined
      ? null
      : translateProgress(language, 'progress.eta', {
          duration: formatDurationSeconds(props.etaSeconds, language),
        });
  const elapsed =
    props.elapsedSeconds === null || props.elapsedSeconds === undefined
      ? null
      : translateProgress(language, 'progress.elapsed', {
          duration: formatDurationSeconds(props.elapsedSeconds, language),
        });
  const percentText =
    model.percent === null
      ? null
      : translateProgress(language, 'progress.percent', {
          percent: formatNumber(Math.round(model.percent), language),
        });
  const extras = (
    model.mode === 'determinate' ? [percentText, doneText, eta] : [elapsed ?? eta]
  ).filter((text): text is string => text !== null && text !== '');
  const ariaLabel = `${label}: ${stateWord}${extras.length === 0 ? '' : `, ${extras.join(', ')}`}`;
  const ariaValueText = `${stateWord}${extras.length === 0 ? '' : `, ${extras.join(', ')}`}`;
  const determinateValue =
    props.done !== null &&
    props.done !== undefined &&
    props.total !== null &&
    props.total !== undefined
      ? { value: props.done, max: props.total }
      : { value: 1, max: 1 };
  const summary = [...(doneText === null ? [] : [doneText]), ...(eta === null ? [] : [eta])].join(
    ', ',
  );

  return (
    <span data-testid={props.testId ?? 'progress-bar-item'}>
      <span>{label}: </span>
      {model.mode === 'determinate' ? (
        <progress
          data-testid="progress-bar"
          value={determinateValue.value}
          max={determinateValue.max}
          aria-label={ariaLabel}
          aria-valuemin={0}
          aria-valuemax={determinateValue.max}
          aria-valuenow={determinateValue.value}
          aria-valuetext={ariaValueText}
        />
      ) : (
        <progress
          data-testid="progress-bar"
          aria-label={ariaLabel}
          aria-valuetext={ariaValueText}
        />
      )}{' '}
      {summary !== '' ? <span data-testid="progress-summary">{summary} </span> : null}
      <span data-testid="progress-state">{stateWord}</span>
    </span>
  );
}
