import { useRef, useState } from 'react';

import { ApiError } from '../../api/client.js';
import { CLIENT_FAILURE_CODE, displayFindings } from '../../api/findings.js';
import type { DisplayFinding } from '../../api/findings.js';
import { formatNumber } from '../../i18n/messages.js';
import type { AppLanguage } from '../../i18n/messages.js';
import { frameRangeLabel } from '../../station/frame.js';
import type { StationFrameRange } from '../../station/types.js';
import type { TakesStationApi } from './api.js';
import { translateTakes } from './messages.js';
import type { TakesMessageKey } from './messages.js';
import {
  applyTakeSelection,
  buildTakeLineNoteInput,
  changedRangesForTakeChange,
  selectedTakeForLine,
  takeDirectChange,
} from './takes.js';
import type { TakeCandidateView, TakeChangeOutcome, TakeLineView } from './types.js';

/**
 * The takes station (task P10.06, feature F-112): the picks page of
 * `packages/takes` ported into the app inside the station frame. Each
 * script line shows its candidate takes as playable clips with the
 * agent's pick marked and its reason beside it, the take the draft
 * uses marked current, and a note field for the line. Clicking
 * another take posts one direct change; on success the line points
 * at the new take, is marked changed with the frames the re-plan
 * touched, and the caller hears about it through `onTakeChanged`, so
 * the rough-cut station shows the same ranges as changed. A refused
 * change shows its findings and keeps the take in the cut.
 *
 * The standalone picks page stays for CLI mode; this station sends
 * no skip or custom range, because the frozen direct-change
 * contract has no such kind: leaving a line out or cutting its own
 * range stays a note or a request-changes at the frame rail.
 */

/**
 * Props of {@link TakesStation}.
 */
export interface TakesStationProps {
  /** The takes station id the direct changes and notes post to. */
  stationId: string;
  /** The interface language. */
  language: AppLanguage;
  /** The draft lines with their candidate takes. */
  lines: readonly TakeLineView[];
  /** The takes station API the picks and notes call. */
  api: TakesStationApi;
  /**
   * Called after a take change succeeds, with the line, the take it
   * held before, the take now in the cut and the changed ranges, so
   * the next station (rough cut) can show the change.
   */
  onTakeChanged?: ((outcome: TakeChangeOutcome) => void) | undefined;
}

/**
 * One failed action shown above the lines: which catalogue pair
 * titles it, and the findings to render (message and hint, never a
 * stack trace).
 */
interface ActionError {
  titleKey: 'takes.changeFailedTitle' | 'takes.noteSaveFailedTitle';
  findings: DisplayFinding[];
}

/**
 * The display findings for one caught failure. An {@link ApiError}
 * keeps its findings, re-localised into the current language; any
 * other throwable becomes one localised finding with the catalogue
 * pair the caller names, so an unexpected throw still lands as a
 * finding instead of a console-only crash.
 *
 * @param caught - The caught value.
 * @param language - The language to show.
 * @param messageKey - Fallback message key for a non-API failure.
 * @param hintKey - Fallback hint key for a non-API failure.
 * @returns Display findings for the alert region.
 */
function errorFindingsFor(
  caught: unknown,
  language: AppLanguage,
  messageKey: TakesMessageKey,
  hintKey: TakesMessageKey,
): DisplayFinding[] {
  if (caught instanceof ApiError) {
    return displayFindings(caught.findings, language);
  }
  return [
    {
      code: CLIENT_FAILURE_CODE,
      message: translateTakes(language, messageKey),
      hint: translateTakes(language, hintKey),
    },
  ];
}

/**
 * The takes station component.
 *
 * @param props - Station id, language, draft lines and API.
 * @returns The lines with their take clips, picks and note fields.
 */
export function TakesStation(props: TakesStationProps) {
  const { api, language, onTakeChanged, stationId } = props;
  const [lines, setLines] = useState<readonly TakeLineView[]>(props.lines);
  const [busyLineId, setBusyLineId] = useState<string | null>(null);
  const [changedByLine, setChangedByLine] = useState<Readonly<Record<string, StationFrameRange[]>>>(
    {},
  );
  const [noteTexts, setNoteTexts] = useState<Readonly<Record<string, string>>>({});
  const [actionError, setActionError] = useState<ActionError | null>(null);
  const rootRef = useRef<HTMLElement>(null);

  const t = (key: TakesMessageKey, slots?: Readonly<Record<string, string>>): string =>
    translateTakes(language, key, slots);

  /**
   * Pauses every other clip on the page, the picks page rule: one
   * take plays at a time, so comparing two takes never layers sound.
   *
   * @param event - The play event of the clip that started.
   */
  function onVideoPlay(event: { currentTarget: HTMLVideoElement }): void {
    rootRef.current?.querySelectorAll('video').forEach((video) => {
      if (video !== event.currentTarget) {
        video.pause();
      }
    });
  }

  /**
   * Uses another take of one line: posts the direct change, and only
   * on success points the line at the new take and marks it changed.
   *
   * @param line - The line whose take changes.
   * @param take - The candidate take to use.
   */
  async function onUseTake(line: TakeLineView, take: TakeCandidateView): Promise<void> {
    const change = takeDirectChange(line, take.id);
    if (change === undefined || busyLineId !== null) {
      return;
    }
    const previous = selectedTakeForLine(line);
    setBusyLineId(line.id);
    setActionError(null);
    try {
      const result = await api.directChange(stationId, change);
      // The server names the ranges its re-plan changed; when it
      // names none, the frames between the old and new takes are
      // the ones the cut moved across.
      const changedRanges =
        result.changedRanges.length > 0
          ? result.changedRanges
          : changedRangesForTakeChange(previous, take);
      setLines((current) => applyTakeSelection(current, line.id, take.id));
      setChangedByLine((current) => ({ ...current, [line.id]: changedRanges }));
      onTakeChanged?.({
        lineId: line.id,
        previousTakeId: previous?.id,
        takeId: take.id,
        changedRanges,
      });
    } catch (caught) {
      setActionError({
        titleKey: 'takes.changeFailedTitle',
        findings: errorFindingsFor(
          caught,
          language,
          'takes.changeFailedTitle',
          'takes.changeFailedHint',
        ),
      });
    } finally {
      setBusyLineId(null);
    }
  }

  /**
   * Adds the note typed on one line, pinned to the take the draft
   * uses for that line. The text stays in the field on failure.
   *
   * @param line - The line the note belongs to.
   */
  async function onSubmitLineNote(line: TakeLineView): Promise<void> {
    const selected = selectedTakeForLine(line);
    const text = noteTexts[line.id] ?? '';
    if (selected === undefined || busyLineId !== null) {
      return;
    }
    const input = buildTakeLineNoteInput(line, selected.id, text);
    if (input === undefined) {
      return;
    }
    setBusyLineId(line.id);
    setActionError(null);
    try {
      await api.addNote(stationId, input);
      setNoteTexts((current) => ({ ...current, [line.id]: '' }));
    } catch (caught) {
      setActionError({
        titleKey: 'takes.noteSaveFailedTitle',
        findings: errorFindingsFor(
          caught,
          language,
          'takes.noteSaveFailedTitle',
          'takes.noteSaveFailedHint',
        ),
      });
    } finally {
      setBusyLineId(null);
    }
  }

  return (
    <section ref={rootRef} data-testid="takes-station" aria-label={t('takes.title')}>
      <h3>{t('takes.title')}</h3>
      {actionError !== null ? (
        <div role="alert" data-testid="takes-action-error">
          <h4>{t(actionError.titleKey)}</h4>
          {actionError.findings.map((finding) => (
            <p key={`${finding.code}-${finding.message}`}>
              <strong>{finding.code}:</strong> {finding.message} {finding.hint}
            </p>
          ))}
        </div>
      ) : null}
      {lines.map((line) => {
        const selected = selectedTakeForLine(line);
        const changedRanges = changedByLine[line.id];
        const noteText = noteTexts[line.id] ?? '';
        const busy = busyLineId === line.id;
        return (
          <section
            key={line.id}
            data-testid="take-line"
            data-line-id={line.id}
            data-changed={changedRanges === undefined ? undefined : 'true'}
            aria-label={t('takes.line', { id: line.id })}
          >
            <h4>
              {t('takes.line', { id: line.id })}
              {line.optional ? (
                <>
                  {' '}
                  <span data-testid="take-line-optional">{t('takes.optional')}</span>
                </>
              ) : null}
              {changedRanges !== undefined ? (
                <>
                  {' '}
                  <span data-testid="take-line-changed">{t('takes.changed')}</span>
                </>
              ) : null}
            </h4>
            <p dir="auto">{line.script}</p>
            {changedRanges !== undefined && changedRanges.length > 0 ? (
              <ul data-testid="take-changed-ranges">
                {changedRanges.map((range) => (
                  <li
                    key={`${String(range.start)}-${String(range.end)}`}
                    data-testid="take-changed-range"
                  >
                    {frameRangeLabel(range, language)}
                  </li>
                ))}
              </ul>
            ) : null}
            {line.takes.length === 0 ? (
              <p>{t('takes.noTakes')}</p>
            ) : (
              <div>
                {line.takes.map((take) => {
                  const isSelected = selected?.id === take.id;
                  const takeLabel = t('takes.takeNumber', {
                    number: formatNumber(take.number, language),
                  });
                  return (
                    <article
                      key={take.id}
                      data-testid="take-candidate"
                      data-take-id={take.id}
                      data-selected={isSelected ? 'true' : undefined}
                      data-agent-pick={take.agentPick ? 'true' : undefined}
                      aria-label={takeLabel}
                    >
                      {take.clipSrc === undefined ? (
                        <div aria-label={takeLabel}>{takeLabel}</div>
                      ) : (
                        <video
                          controls
                          playsInline
                          preload="none"
                          src={take.clipSrc}
                          aria-label={takeLabel}
                          onPlay={onVideoPlay}
                        />
                      )}
                      <p>
                        {takeLabel}
                        {take.agentPick ? (
                          <>
                            {' '}
                            <span data-testid="take-agent-pick">{t('takes.agentPick')}</span>
                          </>
                        ) : null}
                        {isSelected ? (
                          <>
                            {' '}
                            <span data-testid="take-current">{t('takes.currentTake')}</span>
                          </>
                        ) : null}
                      </p>
                      <p>
                        {frameRangeLabel({ start: take.startFrame, end: take.endFrame }, language)}
                      </p>
                      {take.reason !== '' ? <p data-testid="take-reason">{take.reason}</p> : null}
                      {take.transcript !== '' ? <p dir="auto">{take.transcript}</p> : null}
                      {isSelected ? null : (
                        <button
                          type="button"
                          data-testid="take-use"
                          data-take-id={take.id}
                          disabled={busy || busyLineId !== null}
                          onClick={() => {
                            void onUseTake(line, take);
                          }}
                        >
                          {t('takes.useTake')}
                        </button>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void onSubmitLineNote(line);
              }}
            >
              <label>
                {t('takes.noteLabel')}{' '}
                <input
                  data-testid="take-line-note-text"
                  data-line-id={line.id}
                  dir="auto"
                  value={noteText}
                  disabled={selected === undefined}
                  onChange={(event) => {
                    setNoteTexts((current) => ({ ...current, [line.id]: event.target.value }));
                  }}
                />
              </label>
              <button
                type="submit"
                data-testid="take-line-note-add"
                data-line-id={line.id}
                disabled={
                  busy || busyLineId !== null || noteText.trim() === '' || selected === undefined
                }
              >
                {t('takes.noteAdd')}
              </button>
            </form>
          </section>
        );
      })}
    </section>
  );
}
