import { useEffect, useMemo, useState } from 'react';

import { translateProgress } from './messages.js';
import {
  applyProgressStreamEvents,
  elapsedSeconds,
  emptyProgressSnapshots,
  layerLabelKey,
  orderedSnapshots,
} from './progress.js';
import { ProgressBar } from './ProgressBar.js';
import type { ProgressSnapshot, ProgressSnapshotFilter } from './types.js';
import type { AppLanguage } from '../i18n/messages.js';

/**
 * The draft panel progress (task P10.11): one bar per layer of
 * the station's draft, in draft layer order, advancing live
 * from the event stream the shell owns. The caller passes the
 * snapshots already loaded and every stream payload since; the
 * panel folds them in arrival order, so a browser converges
 * without a reload (the same arrangement as the station frame).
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

  const snapshots = useMemo(() => {
    const base = emptyProgressSnapshots();
    for (const snapshot of props.initialSnapshots ?? []) {
      base.set(snapshot.key, snapshot);
    }
    return applyProgressStreamEvents(base, props.streamEvents ?? [], nowMs);
  }, [props.initialSnapshots, props.streamEvents, nowMs]);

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
