import { useEffect, useState } from 'react';

import { translateProgress } from './messages.js';
import {
  elapsedSeconds,
  emptyProgressFoldState,
  foldNewProgressPayloads,
  layerLabelKey,
  orderedSnapshots,
} from './progress.js';
import type { ProgressFoldState } from './progress.js';
import { ProgressBar } from './ProgressBar.js';
import type { ProgressSnapshot, ProgressSnapshotFilter } from './types.js';
import type { AppLanguage } from '../i18n/messages.js';

/**
 * The draft panel progress (task P10.11): one bar per layer of
 * the station's draft, in draft layer order, advancing live
 * from the event stream the shell owns. The caller passes the
 * snapshots already loaded and every stream payload since; the
 * panel folds each payload once, in arrival order, into state
 * with its arrival stamp, so a browser converges without a
 * reload and the one-second tick that refreshes elapsed words
 * never re-stamps a snapshot start (the applied-count
 * arrangement of the station frame and the Queue page).
 */

/**
 * Props of {@link LayerProgressPanel}.
 */
export interface LayerProgressPanelProps {
  /** The interface language. */
  language: AppLanguage;
  /** Snapshots loaded before the stream, in any order. */
  initialSnapshots?: readonly ProgressSnapshot[] | undefined;
  /** Stream payloads in arrival order (raw text or decoded). */
  streamEvents?: readonly unknown[] | undefined;
  /** Only this job's layers. */
  jobId?: string | undefined;
  /** Only this edit's layers. */
  editId?: string | undefined;
  /** Only this station's layers. */
  stationId?: string | undefined;
  /** Fixed now for tests and server rendering; the clock by default. */
  nowMs?: number | undefined;
}

/**
 * The per-layer progress panel of one station draft.
 *
 * @param props - Language, snapshots, stream and filters.
 * @returns The panel, or its empty words before any progress.
 */
export function LayerProgressPanel(props: LayerProgressPanelProps) {
  const [tickNowMs, setTickNowMs] = useState(() => props.nowMs ?? Date.now());
  const nowMs = props.nowMs ?? tickNowMs;
  // Elapsed words move on a slow tick; percents move with the
  // stream itself, so one second is more than smooth enough.
  useEffect(() => {
    if (props.nowMs !== undefined) {
      return undefined;
    }
    const timer = setInterval(() => {
      setTickNowMs(Date.now());
    }, 1_000);
    return () => {
      clearInterval(timer);
    };
  }, [props.nowMs]);

  // Fold-once state: payloads already applied keep the stamp of
  // the render that first saw them, so the tick above (which
  // only moves `nowMs`) never resets a stream snapshot start
  // and elapsed time advances between renders. Adjusting state
  // during render is the React pattern for deriving state from
  // new props; the re-render it triggers commits before paint.
  const streamEvents = props.streamEvents ?? [];
  const [folded, setFolded] = useState<ProgressFoldState>(() =>
    foldNewProgressPayloads(
      emptyProgressFoldState(props.initialSnapshots),
      props.streamEvents ?? [],
      props.nowMs ?? Date.now(),
    ),
  );
  const [previousInitialSnapshots, setPreviousInitialSnapshots] = useState(props.initialSnapshots);
  if (props.initialSnapshots !== previousInitialSnapshots) {
    setPreviousInitialSnapshots(props.initialSnapshots);
    setFolded(
      foldNewProgressPayloads(emptyProgressFoldState(props.initialSnapshots), streamEvents, nowMs),
    );
  } else if (streamEvents.length > folded.appliedCount) {
    setFolded(foldNewProgressPayloads(folded, streamEvents, nowMs));
  } else if (streamEvents.length < folded.appliedCount) {
    // The caller replaced the stream with a shorter list; rebuild
    // from the loaded snapshots instead of keeping stale folds.
    setFolded(
      foldNewProgressPayloads(emptyProgressFoldState(props.initialSnapshots), streamEvents, nowMs),
    );
  }
  const snapshots = folded.snapshots;

  const filter: ProgressSnapshotFilter = {
    ...(props.jobId === undefined ? {} : { jobId: props.jobId }),
    ...(props.editId === undefined ? {} : { editId: props.editId }),
    ...(props.stationId === undefined ? {} : { stationId: props.stationId }),
  };
  const ordered = orderedSnapshots(snapshots, filter);
  const t = (key: Parameters<typeof translateProgress>[1]): string =>
    translateProgress(props.language, key);

  return (
    <section data-testid="draft-progress" aria-label={t('progress.draftTitle')}>
      <h3>{t('progress.draftTitle')}</h3>
      {ordered.length === 0 ? (
        <p>{t('progress.empty')}</p>
      ) : (
        <ul>
          {ordered.map((snapshot) => {
            const labelKey = layerLabelKey(snapshot.layer);
            const label = labelKey !== null ? t(labelKey) : (snapshot.layer ?? snapshot.node);
            return (
              <li
                key={snapshot.key}
                data-testid="layer-progress"
                data-layer={snapshot.layer ?? snapshot.node}
              >
                <ProgressBar
                  label={label}
                  language={props.language}
                  state={snapshot.state}
                  done={snapshot.done}
                  total={snapshot.total}
                  unit={snapshot.unit}
                  etaSeconds={snapshot.etaSeconds}
                  elapsedSeconds={elapsedSeconds(snapshot, nowMs)}
                />
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
