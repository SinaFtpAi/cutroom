import { useEffect, useState } from 'react';
import type { Note, NoteInput } from '@cutwright/schema';

import { ApiError } from '../../api/client.js';
import { CLIENT_FAILURE_CODE, displayFindings } from '../../api/findings.js';
import type { DisplayFinding } from '../../api/findings.js';
import { translate } from '../../i18n/messages.js';
import type { AppLanguage } from '../../i18n/messages.js';
import { Player } from '../../player/Player.js';
import type { EditRate, FrameSelection } from '../../player/types.js';
import { clampFrame } from '../../player/rate.js';
import { Timeline } from '../../timeline/Timeline.js';
import { RangeNoteForm } from '../../timeline/RangeNoteForm.js';
import { normalizeTimelineItems } from '../../timeline/timeline.js';
import { mergeFrameRanges } from '../../station/frame.js';
import type { StationFrameRange } from '../../station/types.js';
import type { GraphicsSoundApi } from './api.js';
import {
  buildCueToggleChange,
  cuesInRanges,
  laneAudible,
  normalizeCues,
  toggleLaneMute,
  toggleLaneSolo,
} from './graphics-sound.js';
import { soundLaneMessageKey, translateGraphicsSound } from './messages.js';
import type { GraphicsSoundMessageKey } from './messages.js';
import { DEFAULT_LANE_MIX, SOUND_LANE_KINDS } from './types.js';
import type { CueDraft, CueView, LaneMixState, SoundLaneItem, SoundLaneKind } from './types.js';

/**
 * The graphics and sound station body (task P10.08, split c;
 * `plan/factory.md` section 3 station 6): the proxy player over
 * the timeline, the cue list whose items select their cue range
 * for a range note, each cue's shown toggle as the frozen
 * `cue-toggle` direct change, and the music and SFX lanes with
 * mute and solo preview state. A revised draft's changed ranges
 * mark the cues they cover, so after a request-changes round the
 * approver sees the revised cue highlighted at its range.
 * The station frame (P10.03) owns holds, notes and approval
 * around this body.
 */

/**
 * Props of {@link GraphicsSoundStation}.
 */
export interface GraphicsSoundStationProps {
  /** The interface language. */
  language: AppLanguage;
  /** The edit's rational frame rate. */
  rate: EditRate;
  /** Frames in the draft (end exclusive). */
  totalFrames: number;
  /** The draft's graphic cues. */
  cues: readonly CueDraft[];
  /** Items on the music lane. */
  music?: readonly SoundLaneItem[] | undefined;
  /** Items on the SFX lane. */
  sfx?: readonly SoundLaneItem[] | undefined;
  /** Proxy media URL; omitted renders the player's plain surface. */
  src?: string | undefined;
  /** Stored notes of the station; range and frame notes mark the timeline. */
  notes?: readonly Note[] | undefined;
  /** Ranges a revision changed; covered cues are marked changed. */
  changedRanges?: readonly StationFrameRange[] | undefined;
  /** The station id a direct change is posted to. */
  stationId?: string | undefined;
  /** The direct-change client; without it a cue toggle stays local. */
  api?: GraphicsSoundApi | undefined;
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
 * The graphics and sound station component.
 *
 * @param props - Language, rate, cues, sound lanes and callbacks.
 * @returns The player, timeline, cue list and lane controls.
 */
export function GraphicsSoundStation(props: GraphicsSoundStationProps) {
  const { api, language, onFrameChange, onSubmitNote, rate, stationId, totalFrames } = props;
  const [cues, setCues] = useState<CueView[]>(() => normalizeCues(props.cues, totalFrames));
  const [currentFrame, setCurrentFrame] = useState(0);
  const [selection, setSelection] = useState<FrameSelection | undefined>(undefined);
  const [mix, setMix] = useState<LaneMixState>(DEFAULT_LANE_MIX);
  const [localChangedRanges, setLocalChangedRanges] = useState<StationFrameRange[]>([]);
  const [findings, setFindings] = useState<DisplayFinding[]>([]);
  const [busy, setBusy] = useState(false);

  // A revised draft arrives as new cues from the caller; the list
  // follows it, so the revision shows instead of the old draft.
  const incomingCues = props.cues;
  useEffect(() => {
    setCues(normalizeCues(incomingCues, totalFrames));
  }, [incomingCues, totalFrames]);

  const t = (key: GraphicsSoundMessageKey, slots?: Readonly<Record<string, string>>): string =>
    translateGraphicsSound(language, key, slots);
  const changedRanges = mergeFrameRanges([...(props.changedRanges ?? []), ...localChangedRanges]);
  const changedCueIds = new Set(cuesInRanges(cues, changedRanges).map((cue) => cue.id));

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
   * Selects one cue's range and seeks to its start, so a following
   * range note or request changes names exactly that cue range.
   *
   * @param cue - The cue to select.
   */
  function onSelectCue(cue: CueView): void {
    seek(cue.startFrame);
    setSelection({ start: cue.startFrame, end: cue.endFrame });
  }

  /**
   * Toggles one cue shown or hidden: locally at once, then through
   * the frozen direct change, restoring the cue and showing the
   * findings when the server refuses.
   *
   * @param cue - The cue to toggle.
   */
  function onToggleCue(cue: CueView): void {
    if (busy) {
      return;
    }
    const nextEnabled = !cue.enabled;
    const previousCues = cues;
    setCues((current) =>
      current.map((candidate) =>
        candidate.id === cue.id ? { ...candidate, enabled: nextEnabled } : candidate,
      ),
    );
    setFindings([]);
    if (api === undefined || stationId === undefined) {
      return;
    }
    setBusy(true);
    void api
      .directChange(stationId, buildCueToggleChange(cue.id, nextEnabled))
      .then((result) => {
        if (result.changedRanges.length > 0) {
          setLocalChangedRanges((previous) =>
            mergeFrameRanges([...previous, ...result.changedRanges]),
          );
        }
      })
      .catch((caught: unknown) => {
        setCues(previousCues);
        setFindings(
          caught instanceof ApiError
            ? displayFindings(caught.findings, language)
            : [
                {
                  code: CLIENT_FAILURE_CODE,
                  message: t('gs.toggleFailedTitle'),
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
   * Renders one sound lane: its items, its audible state and the
   * mute and solo toggles of the preview mix.
   *
   * @param lane - The sound lane kind.
   * @param items - The lane's items on the timeline.
   * @returns The lane row.
   */
  function laneRow(lane: SoundLaneKind, items: readonly SoundLaneItem[]) {
    const audible = laneAudible(lane, mix);
    const label = t(soundLaneMessageKey(lane));
    return (
      <div key={lane} data-testid={`lane-${lane}`} data-audible={audible}>
        {/* h4, not h5: the lane rows sit under the cues h3, so h5 skipped a level (P10.10 fix round). */}
        <h4>{label}</h4>
        <p>{audible ? t('gs.audible') : t('gs.silent')}</p>
        <button
          type="button"
          data-testid={`lane-mute-${lane}`}
          aria-pressed={mix.muted[lane]}
          onClick={() => {
            setMix((current) => toggleLaneMute(current, lane));
          }}
        >
          {t('gs.mute', { lane: label })}
        </button>
        <button
          type="button"
          data-testid={`lane-solo-${lane}`}
          aria-pressed={mix.solo[lane]}
          onClick={() => {
            setMix((current) => toggleLaneSolo(current, lane));
          }}
        >
          {t('gs.solo', { lane: label })}
        </button>
        <ol>
          {normalizeTimelineItems(items, totalFrames).map((item) => (
            <li key={item.id}>
              <button
                type="button"
                data-testid={`lane-item-${item.id}`}
                data-start-frame={item.startFrame}
                data-end-frame={item.endFrame}
                onClick={() => {
                  seek(item.startFrame);
                  setSelection({ start: item.startFrame, end: item.endFrame });
                }}
              >
                {item.label ?? item.id}
              </button>
            </li>
          ))}
        </ol>
      </div>
    );
  }

  return (
    <section data-testid="graphics-sound-station" aria-label={t('gs.title')}>
      <h2>{t('gs.title')}</h2>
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
        cues={cues.map((cue) => ({
          id: cue.id,
          ...(cue.label === undefined ? {} : { label: cue.label }),
          startFrame: cue.startFrame,
          endFrame: cue.endFrame,
        }))}
        notes={props.notes ?? []}
        onSeekFrame={seek}
        onSelectionChange={setSelection}
      />

      <FindingsAlert
        testId="gs-toggle-error"
        title={t('gs.toggleFailedTitle')}
        findings={findings}
      />

      <section aria-label={t('gs.cuesTitle')}>
        <h3>{t('gs.cuesTitle')}</h3>
        {cues.length === 0 ? (
          <p>{t('gs.noCues')}</p>
        ) : (
          <ol>
            {cues.map((cue) => {
              const changed = changedCueIds.has(cue.id);
              const cueLabel = cue.label ?? cue.id;
              return (
                <li
                  key={cue.id}
                  data-testid={`cue-item-${cue.id}`}
                  data-changed={changed}
                  data-enabled={cue.enabled}
                  data-start-frame={cue.startFrame}
                  data-end-frame={cue.endFrame}
                  style={
                    changed
                      ? { outline: '2px solid currentColor' }
                      : cue.enabled
                        ? undefined
                        : { opacity: 0.55 }
                  }
                >
                  <button
                    type="button"
                    data-testid={`cue-select-${cue.id}`}
                    onClick={() => {
                      onSelectCue(cue);
                    }}
                  >
                    {cueLabel}
                  </button>
                  {changed ? <span>{t('gs.changed')}</span> : null}
                  <button
                    type="button"
                    data-testid={`cue-toggle-${cue.id}`}
                    aria-pressed={cue.enabled}
                    aria-label={t(cue.enabled ? 'gs.hideCue' : 'gs.showCue', { label: cueLabel })}
                    disabled={busy}
                    onClick={() => {
                      onToggleCue(cue);
                    }}
                  >
                    {cue.enabled
                      ? t('gs.hideCue', { label: cueLabel })
                      : t('gs.showCue', { label: cueLabel })}
                  </button>
                </li>
              );
            })}
          </ol>
        )}
      </section>

      <section aria-label={t('gs.title')}>
        {SOUND_LANE_KINDS.map((lane) =>
          laneRow(lane, lane === 'music' ? (props.music ?? []) : (props.sfx ?? [])),
        )}
      </section>

      {onSubmitNote !== undefined ? (
        <RangeNoteForm language={language} selection={selection} onSubmitNote={onSubmitNote} />
      ) : null}
    </section>
  );
}
