import { useEffect, useState } from 'react';
import type { Note, NoteInput } from '@cutwright/schema';

import { ApiError } from '../../api/client.js';
import { CLIENT_FAILURE_CODE, displayFindings } from '../../api/findings.js';
import type { DisplayFinding } from '../../api/findings.js';
import { formatNumber, translate } from '../../i18n/messages.js';
import type { AppLanguage } from '../../i18n/messages.js';
import { Player } from '../../player/Player.js';
import type { EditRate, FrameSelection } from '../../player/types.js';
import { clampFrame } from '../../player/rate.js';
import { Timeline } from '../../timeline/Timeline.js';
import { RangeNoteForm } from '../../timeline/RangeNoteForm.js';
import { normalizeTimelineItems } from '../../timeline/timeline.js';
import type { TimelineItem } from '../../timeline/types.js';
import { mergeFrameRanges } from '../../station/frame.js';
import type { StationFrameRange } from '../../station/types.js';
import type { StationDirectChangeClient } from './api.js';
import { translateRoughCut } from './messages.js';
import type { RoughCutMessageKey } from './messages.js';
import { applyCutNudge, buildCutNudgeChange, clampNudgeFrame, cutsFromShots } from './rough-cut.js';

/**
 * The rough-cut station body (task P10.08, split a; `plan/factory.md`
 * section 3 station 3): the proxy player over the timeline, a
 * segments and shots strip whose items seek the player, and the
 * cut points with frame nudges. A nudge moves the shared shot
 * boundary locally at once, then sends the frozen `cut-nudge`
 * direct change; a refused call restores the strip and shows the
 * findings, and a successful one highlights the ranges the server
 * re-rendered. The station frame (P10.03) owns holds, notes and
 * approval around this body.
 */

/**
 * Props of {@link RoughCutStation}.
 */
export interface RoughCutStationProps {
  /** The interface language. */
  language: AppLanguage;
  /** The edit's rational frame rate. */
  rate: EditRate;
  /** Frames in the draft (end exclusive). */
  totalFrames: number;
  /** The draft's segments, as timeline spans. */
  segments: readonly TimelineItem[];
  /** The draft's shots, as timeline spans. */
  shots: readonly TimelineItem[];
  /** Proxy media URL; omitted renders the player's plain surface. */
  src?: string | undefined;
  /** Stored notes of the station; range and frame notes mark the timeline. */
  notes?: readonly Note[] | undefined;
  /** Ranges a revision changed, highlighted on the cut rows. */
  changedRanges?: readonly StationFrameRange[] | undefined;
  /** The station id a direct change is posted to. */
  stationId?: string | undefined;
  /** The direct-change client; without it a nudge stays local. */
  api?: StationDirectChangeClient | undefined;
  /** Saves a range note; the form renders only when this is given. */
  onSubmitNote?: ((input: NoteInput) => Promise<boolean>) | undefined;
  /** Called with the playhead frame after any seek. */
  onFrameChange?: ((frame: number) => void) | undefined;
}

/**
 * Shows direct-change findings as code, message and hint in an
 * alert region. Nothing else about a failure is rendered.
 *
 * @param props - Test id, title and findings to show.
 * @returns The alert block.
 */
function FindingsAlert(props: {
  testId: string;
  title: string;
  findings: readonly DisplayFinding[];
}) {
  if (props.findings.length === 0) {
    return null;
  }
  return (
    <div role="alert" data-testid={props.testId}>
      <h3>{props.title}</h3>
      {props.findings.map((finding) => (
        <p key={`${finding.code}-${finding.message}`}>
          <strong>{finding.code}:</strong> {finding.message} {finding.hint}
        </p>
      ))}
    </div>
  );
}

/**
 * The rough-cut station component.
 *
 * @param props - Language, rate, draft spans, notes and callbacks.
 * @returns The player, timeline, strip and cut controls.
 */
export function RoughCutStation(props: RoughCutStationProps) {
  const { api, language, onFrameChange, onSubmitNote, rate, stationId, totalFrames } = props;
  const [shots, setShots] = useState<TimelineItem[]>(() =>
    normalizeTimelineItems(props.shots, totalFrames),
  );
  const [currentFrame, setCurrentFrame] = useState(0);
  const [selection, setSelection] = useState<FrameSelection | undefined>(undefined);
  const [localChangedRanges, setLocalChangedRanges] = useState<StationFrameRange[]>([]);
  const [findings, setFindings] = useState<DisplayFinding[]>([]);
  const [busy, setBusy] = useState(false);

  // A revised draft arrives as new shot spans from the caller; the
  // local strip follows it, so a revision round never shows the
  // pre-revision boundaries.
  const incomingShots = props.shots;
  useEffect(() => {
    setShots(normalizeTimelineItems(incomingShots, totalFrames));
  }, [incomingShots, totalFrames]);

  const t = (key: RoughCutMessageKey, slots?: Readonly<Record<string, string>>): string =>
    translateRoughCut(language, key, slots);
  const changedRanges = mergeFrameRanges([...(props.changedRanges ?? []), ...localChangedRanges]);
  const cuts = cutsFromShots(shots, totalFrames);

  /**
   * Seeks the player, keeping the frame inside the timeline.
   *
   * @param frame - The frame to show.
   */
  function seek(frame: number): void {
    const clamped = clampFrame(frame, totalFrames);
    setCurrentFrame(clamped);
    onFrameChange?.(clamped);
  }

  /**
   * Shows one strip item: seeks to its start and selects its span,
   * so a following range note covers exactly that item.
   *
   * @param item - The segment or shot timeline item.
   */
  function showItem(item: TimelineItem): void {
    seek(item.startFrame);
    setSelection({ start: item.startFrame, end: item.endFrame });
  }

  /**
   * Nudges one cut by the requested signed frames, clamped between
   * its neighbours. The boundary moves at once; the direct change
   * confirms it, and a refusal restores the previous strip.
   *
   * @param cutId - The starting shot id naming the cut.
   * @param deltaFrames - The requested signed move.
   */
  function onNudge(cutId: string, deltaFrames: number): void {
    if (busy) {
      return;
    }
    const cutIndex = cuts.findIndex((cut) => cut.id === cutId);
    const cut = cuts[cutIndex];
    if (cut === undefined) {
      return;
    }
    const previousFrame = cutIndex > 0 ? (cuts[cutIndex - 1]?.frame ?? 0) : 0;
    const nextFrame = cuts[cutIndex + 1]?.frame ?? totalFrames;
    const newFrame = clampNudgeFrame(
      cut.frame + deltaFrames,
      previousFrame,
      nextFrame,
      totalFrames,
    );
    const change = buildCutNudgeChange(cutId, newFrame - cut.frame);
    if (change === undefined) {
      return;
    }
    const previousShots = shots;
    setShots(applyCutNudge(shots, cutId, newFrame, totalFrames));
    setFindings([]);
    if (api === undefined || stationId === undefined) {
      return;
    }
    setBusy(true);
    void api
      .directChange(stationId, change)
      .then((result) => {
        if (result.changedRanges.length > 0) {
          setLocalChangedRanges((previous) =>
            mergeFrameRanges([...previous, ...result.changedRanges]),
          );
        }
      })
      .catch((caught: unknown) => {
        setShots(previousShots);
        setFindings(
          caught instanceof ApiError
            ? displayFindings(caught.findings, language)
            : [
                {
                  code: CLIENT_FAILURE_CODE,
                  message: t('roughCut.nudgeFailedTitle'),
                  hint: translate(language, 'error.requestFailed.hint'),
                },
              ],
        );
      })
      .finally(() => {
        setBusy(false);
      });
  }

  /**
   * Whether a cut sits inside a changed range.
   *
   * @param frame - The cut frame.
   * @returns True when a changed range covers the cut.
   */
  function cutChanged(frame: number): boolean {
    // Ranges are end-exclusive (FrameRange in core `time.ts`): the
    // frames they name run from start up to the frame before end, so
    // a cut exactly at the end is outside the re-rendered range.
    return changedRanges.some((range) => frame >= range.start && frame < range.end);
  }

  return (
    <section data-testid="rough-cut-station" aria-label={t('roughCut.title')}>
      <h2>{t('roughCut.title')}</h2>
      <Player
        rate={rate}
        totalFrames={totalFrames}
        language={language}
        {...(props.src === undefined ? {} : { src: props.src })}
        currentFrame={currentFrame}
        selection={selection}
        onFrameChange={(frame) => {
          setCurrentFrame(frame);
          onFrameChange?.(frame);
        }}
        onSelectionChange={setSelection}
      />
      <Timeline
        totalFrames={totalFrames}
        currentFrame={currentFrame}
        selection={selection}
        language={language}
        segments={props.segments}
        shots={shots}
        notes={props.notes ?? []}
        onSeekFrame={seek}
        onSelectionChange={setSelection}
      />

      <FindingsAlert
        testId="rough-cut-nudge-error"
        title={t('roughCut.nudgeFailedTitle')}
        findings={findings}
      />

      <section aria-label={t('roughCut.segmentsTitle')}>
        <h3>{t('roughCut.segmentsTitle')}</h3>
        {normalizeTimelineItems(props.segments, totalFrames).length === 0 ? (
          <p>{t('roughCut.noShots')}</p>
        ) : (
          <ol>
            {normalizeTimelineItems(props.segments, totalFrames).map((segment) => (
              <li key={segment.id}>
                <button
                  type="button"
                  data-testid={`rough-segment-${segment.id}`}
                  data-start-frame={segment.startFrame}
                  data-end-frame={segment.endFrame}
                  onClick={() => {
                    showItem(segment);
                  }}
                >
                  {segment.label ?? segment.id}
                </button>
              </li>
            ))}
          </ol>
        )}
      </section>

      <section aria-label={t('roughCut.shotsTitle')}>
        <h3>{t('roughCut.shotsTitle')}</h3>
        {shots.length === 0 ? (
          <p>{t('roughCut.noShots')}</p>
        ) : (
          <ol>
            {shots.map((shot) => (
              <li key={shot.id}>
                <button
                  type="button"
                  data-testid={`rough-shot-${shot.id}`}
                  data-start-frame={shot.startFrame}
                  data-end-frame={shot.endFrame}
                  onClick={() => {
                    showItem(shot);
                  }}
                >
                  {shot.label ?? shot.id}
                </button>
              </li>
            ))}
          </ol>
        )}
      </section>

      <section aria-label={t('roughCut.cutsTitle')}>
        <h3>{t('roughCut.cutsTitle')}</h3>
        <ol>
          {cuts.map((cut) => {
            const changed = cutChanged(cut.frame);
            return (
              <li
                key={cut.id}
                data-testid={`rough-cut-row-${cut.id}`}
                data-changed={changed}
                style={changed ? { outline: '2px solid currentColor' } : undefined}
              >
                <button
                  type="button"
                  data-testid={`rough-cut-frame-${cut.id}`}
                  onClick={() => {
                    seek(cut.frame);
                  }}
                >
                  {t('roughCut.cutFrame', { frame: formatNumber(cut.frame, language) })}
                </button>
                {changed ? <span>{t('roughCut.changed')}</span> : null}
                <button
                  type="button"
                  data-testid={`rough-nudge-back10-${cut.id}`}
                  disabled={busy}
                  onClick={() => {
                    onNudge(cut.id, -10);
                  }}
                >
                  {t('roughCut.nudgeBack10')}
                </button>
                <button
                  type="button"
                  data-testid={`rough-nudge-back-${cut.id}`}
                  disabled={busy}
                  onClick={() => {
                    onNudge(cut.id, -1);
                  }}
                >
                  {t('roughCut.nudgeBack')}
                </button>
                <button
                  type="button"
                  data-testid={`rough-nudge-forward-${cut.id}`}
                  disabled={busy}
                  onClick={() => {
                    onNudge(cut.id, 1);
                  }}
                >
                  {t('roughCut.nudgeForward')}
                </button>
                <button
                  type="button"
                  data-testid={`rough-nudge-forward10-${cut.id}`}
                  disabled={busy}
                  onClick={() => {
                    onNudge(cut.id, 10);
                  }}
                >
                  {t('roughCut.nudgeForward10')}
                </button>
              </li>
            );
          })}
        </ol>
      </section>

      {onSubmitNote !== undefined ? (
        <RangeNoteForm language={language} selection={selection} onSubmitNote={onSubmitNote} />
      ) : null}
    </section>
  );
}
