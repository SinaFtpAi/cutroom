import { useEffect, useReducer, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { displayFindings, CLIENT_FAILURE_CODE } from '../api/findings.js';
import type { ApiFinding } from '../api/findings.js';
import { translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';
import {
  approveNeedsConfirmation,
  applyStationStreamEvent,
  canApproveStation,
  canRedoStation,
  canRequestChangesStation,
  canTakeHold,
  createStationFrameState,
  deriveHold,
  framePositionLabel,
  frameRangeLabel,
  isNoteResolved,
  presenceForState,
  roundCountLabel,
  seekFrameForFinding,
  seekFrameForJudgeProblem,
  sortDraftFindings,
  sortJudgeProblems,
  sortNotesForPanel,
  stationFrameReducer,
  stationShortcutForKey,
  validateRedoReason,
} from './frame.js';
import type { StationFrameAction, StationFrameState } from './frame.js';
import {
  noteScopeMessageKey,
  noteTopicMessageKey,
  stationNameMessageKey,
  stationStateMessageKey,
  translateStation,
} from './messages.js';
import type { StationMessageKey } from './messages.js';
import {
  addStationNote,
  approveStation,
  redoStation,
  releaseStationHold,
  requestStationChanges,
  stationNoteInputFromText,
  takeStationHold,
} from './actions.js';
import type { StationApi } from './api.js';
import { parseStationStreamEvent, parseStationStreamText } from './stream.js';
import type { StationStreamEventView } from './stream.js';
import type {
  DraftFindingView,
  JudgeProblemView,
  StationFrameRange,
  StationHoldView,
  StationSummary,
} from './types.js';
import type { Note } from '@cutwright/schema';

/**
 * The shared frame of every station page (task P10.03, design spec
 * section 8): the station head with its state chip, round count and
 * hold and presence sentence, the work area slot later station tasks
 * fill (player and timeline land in P10.04), and the rail with the
 * notes panel, the draft findings and judge problems linked to
 * frames, and the actions. Approve is one click with no confirmation
 * except at final; request changes and redo never open a dialog.
 *
 * The caller keys this component by station id and owns the one
 * event stream of the shell: it passes each station stream payload
 * in `streamEvents` (raw decoded JSON or already parsed), and the
 * frame applies them in order, so two browsers converge live.
 */

/**
 * Props of {@link StationFrame}.
 */
export interface StationFrameProps {
  /** The station row the frame shows. */
  station: StationSummary;
  /** The signed-in viewer's user id. */
  viewerId: string;
  /** The interface language. */
  language: AppLanguage;
  /** The station API the actions call. */
  api: StationApi;
  /** The hold already loaded for this station, if any. */
  initialHold?: StationHoldView | null;
  /** The notes already loaded for this station. */
  initialNotes?: readonly Note[];
  /** Changed ranges reported by an earlier invalidation. */
  initialChangedRanges?: readonly StationFrameRange[];
  /** The current draft's findings, linked to their frames. */
  findings?: readonly DraftFindingView[];
  /** The current draft's judge problems, linked to their frames. */
  judgeProblems?: readonly JudgeProblemView[];
  /** Display names by user id, for authors and holders. */
  userNames?: Readonly<Record<string, string>>;
  /** Other user ids currently watching this station. */
  viewers?: readonly string[];
  /** Station stream payloads in arrival order (raw or parsed). */
  streamEvents?: readonly unknown[];
  /** Whether a next station exists (for the next shortcut). */
  hasNextStation?: boolean;
  /** Called with the next station id when approve names one. */
  onNavigateNext?: (nextStationId: string) => void;
  /** Called by the next button and shortcut when approved. */
  onNextStation?: () => void;
  /** Called after this viewer's own approve succeeds. */
  onApproved?: () => void;
  /** Called to move the player to a finding or judge frame. */
  onSeekFrame?: (frame: number) => void;
  /** The station work area (player, timeline, station body). */
  children?: ReactNode;
}

/**
 * One frame action: a reducer action, or one live stream event.
 */
type FrameUiAction = StationFrameAction | { type: 'streamEvent'; event: StationStreamEventView };

/**
 * The UI reducer: stream events go through the pure stream applier,
 * everything else through the frame reducer.
 *
 * @param state - The current frame state.
 * @param action - The action to apply.
 * @returns The next frame state.
 */
function frameUiReducer(state: StationFrameState, action: FrameUiAction): StationFrameState {
  return action.type === 'streamEvent'
    ? applyStationStreamEvent(state, action.event)
    : stationFrameReducer(state, action);
}

/**
 * Parses one stream payload prop, raw text or decoded JSON.
 *
 * @param value - The payload.
 * @returns The typed event, or undefined when it is not one.
 */
function toStreamEvent(value: unknown): StationStreamEventView | undefined {
  return typeof value === 'string' ? parseStationStreamText(value) : parseStationStreamEvent(value);
}

/**
 * Builds the initial state from the props and applies the stream
 * events the caller already collected.
 *
 * @param props - The frame props.
 * @returns The initial state.
 */
function initialFrameState(props: StationFrameProps): StationFrameState {
  let state = createStationFrameState({
    viewerId: props.viewerId,
    station: props.station,
    hold: props.initialHold ?? null,
    notes: props.initialNotes ?? [],
    changedRanges: props.initialChangedRanges ?? [],
  });
  for (const value of props.streamEvents ?? []) {
    const event = toStreamEvent(value);
    if (event !== undefined) {
      state = applyStationStreamEvent(state, event);
    }
  }
  return state;
}

/**
 * Whether a keyboard event target is a field where typing must never
 * trigger a station shortcut.
 *
 * @param target - The event target.
 * @returns True for inputs, textareas, selects and editable elements.
 */
function isFieldTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable)
  );
}

/**
 * The shared station frame component.
 *
 * @param props - Station, viewer, language, API and frame data.
 * @returns The station frame with its work area slot.
 */
export function StationFrame(props: StationFrameProps) {
  const { api, language, onApproved, onNavigateNext, onNextStation, onSeekFrame } = props;
  const [state, dispatch] = useReducer(frameUiReducer, props, initialFrameState);
  const [now, setNow] = useState(() => new Date());
  const [busy, setBusyState] = useState(false);
  // The ref mirrors `busy` synchronously: a second key press can land
  // before React re-renders (and re-binds the key handler) with the
  // new state, and only the ref already reads true by then.
  const busyRef = useRef(false);
  const [noteText, setNoteText] = useState('');
  const [redoReason, setRedoReason] = useState('');
  const [confirmingFinal, setConfirmingFinal] = useState(false);
  const noteInputRef = useRef<HTMLInputElement>(null);
  const appliedStreamCountRef = useRef((props.streamEvents ?? []).length);

  const t = (key: StationMessageKey, slots?: Readonly<Record<string, string>>): string =>
    translateStation(language, key, slots);
  const displayName = (userId: string, knownName?: string): string =>
    props.userNames?.[userId] ?? knownName ?? userId;

  /**
   * Shows a localised failure for a non-API error, so an unexpected
   * throw still lands as a finding instead of a console-only crash.
   */
  function dispatchGenericFailure(): void {
    const finding: ApiFinding = {
      code: CLIENT_FAILURE_CODE,
      severity: 'error',
      message: translate(language, 'error.requestFailed.message'),
      hint: translate(language, 'error.requestFailed.hint'),
    };
    dispatch({ type: 'actionFailed', findings: [finding] });
  }

  /**
   * Marks a station action as in flight or finished, in both the ref
   * the guards read and the state the buttons render from.
   *
   * @param value - True while an action runs.
   */
  function setBusy(value: boolean): void {
    busyRef.current = value;
    setBusyState(value);
  }

  // Apply stream payloads the caller appends after the first paint.
  const streamEvents = props.streamEvents ?? [];
  useEffect(() => {
    const fromIndex = appliedStreamCountRef.current;
    for (let index = fromIndex; index < streamEvents.length; index += 1) {
      const event = toStreamEvent(streamEvents[index]);
      if (event !== undefined) {
        dispatch({ type: 'streamEvent', event });
      }
    }
    appliedStreamCountRef.current = streamEvents.length;
  }, [streamEvents]);

  // Re-derive hold expiry on a slow tick so an expired hold becomes
  // takeable on an open page without a reload.
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(new Date());
    }, 10_000);
    return () => {
      clearInterval(timer);
    };
  }, []);

  /**
   * Approves the station, arming the final confirmation first at
   * final and navigating onward when the server names the next
   * station. Does nothing while another action is in flight, so a
   * double press never sends a duplicate approve.
   */
  async function onApprove(): Promise<void> {
    if (busyRef.current) {
      return;
    }
    if (approveNeedsConfirmation(state.stationName) && !confirmingFinal) {
      setConfirmingFinal(true);
      return;
    }
    setBusy(true);
    try {
      const result = await approveStation(api, state.stationId, dispatch);
      if (result !== undefined) {
        setConfirmingFinal(false);
        if (result.nextStationId !== undefined && onNavigateNext !== undefined) {
          onNavigateNext(result.nextStationId);
        } else {
          onApproved?.();
        }
      }
    } catch {
      dispatchGenericFailure();
    } finally {
      setBusy(false);
    }
  }

  /**
   * Requests changes with the rail note when one is typed, else
   * focuses the note field (design spec section 12, key R).
   */
  function onRequestChanges(): void {
    const noteInput = stationNoteInputFromText(noteText);
    if (noteInput === undefined) {
      noteInputRef.current?.focus();
      return;
    }
    setBusy(true);
    void requestStationChanges(api, state.stationId, dispatch, noteInput)
      .then((succeeded) => {
        if (succeeded) {
          setNoteText('');
        }
      })
      .catch(dispatchGenericFailure)
      .finally(() => {
        setBusy(false);
      });
  }

  // Keyboard shortcuts for approve and next (design spec section 12).
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape' && confirmingFinal) {
        setConfirmingFinal(false);
        event.preventDefault();
        return;
      }
      const shortcut = stationShortcutForKey(
        {
          key: event.key,
          code: event.code,
          altKey: event.altKey,
          ctrlKey: event.ctrlKey,
          metaKey: event.metaKey,
          repeat: event.repeat,
          targetIsField: isFieldTarget(event.target),
        },
        {
          stationName: state.stationName,
          stationState: state.stationState,
          hasNextStation: props.hasNextStation ?? onNextStation !== undefined,
          busy: busyRef.current,
        },
      );
      if (shortcut === undefined) {
        return;
      }
      event.preventDefault();
      switch (shortcut) {
        case 'approve':
        case 'approveFinal':
          void onApprove();
          break;
        case 'requestChanges':
        case 'newNote':
          noteInputRef.current?.focus();
          break;
        case 'nextStation':
          onNextStation?.();
          break;
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  });

  const hold = deriveHold(state, now);
  const holdName = hold.kind === 'none' ? '' : displayName(hold.hold.userId, hold.hold.userName);
  const holdSentence =
    hold.kind === 'none'
      ? t('station.hold.none')
      : hold.kind === 'mine'
        ? t('station.hold.mine')
        : hold.expired
          ? t('station.hold.expired', { name: holdName })
          : t('station.hold.theirs', { name: holdName });
  const otherViewers = presenceForState(state, props.viewers ?? [])
    .filter((entry) => !entry.isHolder)
    .map((entry) => displayName(entry.userId))
    .join(', ');

  const noticeText =
    state.notice === null
      ? undefined
      : state.notice.kind === 'holdTakenOver'
        ? t('station.notice.holdTakenOver', {
            name: displayName(state.notice.userId ?? '', state.hold?.userName),
          })
        : state.notice.kind === 'holdExpired'
          ? state.notice.userId === state.viewerId
            ? t('station.notice.yourHoldExpired')
            : t('station.notice.holdExpired')
          : t('station.notice.holdReleased', {
              name: displayName(state.notice.userId ?? ''),
            });

  const sortedNotes = sortNotesForPanel(state.notes);
  const sortedFindings = sortDraftFindings(props.findings ?? []);
  const sortedProblems = sortJudgeProblems(props.judgeProblems ?? []);
  const redoCheck = validateRedoReason(redoReason);
  const isFinal = approveNeedsConfirmation(state.stationName);

  return (
    <section data-testid="station-frame" aria-label={t(stationNameMessageKey(state.stationName))}>
      <header>
        <h1>{t(stationNameMessageKey(state.stationName))}</h1>
        <span data-testid="station-state">{t(stationStateMessageKey(state.stationState))}</span>
        <span data-testid="station-round">{roundCountLabel(state.rounds, language)}</span>
        <p data-testid="station-hold" role="status">
          {holdSentence}
        </p>
        {otherViewers !== '' ? (
          <p data-testid="station-presence-others">
            {t('station.presence.alsoHere', { names: otherViewers })}
          </p>
        ) : null}
        {hold.kind === 'none' ? (
          <button
            type="button"
            data-testid="hold-take"
            disabled={busy || !canTakeHold(state, now)}
            onClick={() => {
              setBusy(true);
              void takeStationHold(api, state.stationId, dispatch)
                .catch(dispatchGenericFailure)
                .finally(() => {
                  setBusy(false);
                });
            }}
          >
            {t('station.hold.take')}
          </button>
        ) : hold.kind === 'mine' ? (
          <button
            type="button"
            data-testid="hold-release"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void releaseStationHold(api, state.stationId, state.viewerId, dispatch)
                .catch(dispatchGenericFailure)
                .finally(() => {
                  setBusy(false);
                });
            }}
          >
            {t('station.hold.release')}
          </button>
        ) : hold.expired ? (
          <button
            type="button"
            data-testid="hold-take"
            disabled={busy || !canTakeHold(state, now)}
            onClick={() => {
              setBusy(true);
              void takeStationHold(api, state.stationId, dispatch)
                .catch(dispatchGenericFailure)
                .finally(() => {
                  setBusy(false);
                });
            }}
          >
            {t('station.hold.takeOver')}
          </button>
        ) : null}
      </header>

      {noticeText !== undefined ? (
        <p data-testid="station-notice" role="status">
          {noticeText}
        </p>
      ) : null}

      {state.actionFindings.length > 0 ? (
        <div role="alert" data-testid="station-action-error">
          <h2>{t('station.actionFailedTitle')}</h2>
          {displayFindings(state.actionFindings, language).map((finding) => (
            <p key={`${finding.code}-${finding.message}`}>
              <strong>{finding.code}:</strong> {finding.message} {finding.hint}
            </p>
          ))}
        </div>
      ) : null}

      {state.changedRanges.length > 0 ? (
        <section aria-label={t('station.changedRangesTitle')}>
          <h2>{t('station.changedRangesTitle')}</h2>
          <ul>
            {state.changedRanges.map((range) => (
              <li key={`${String(range.start)}-${String(range.end)}`} data-testid="changed-range">
                {frameRangeLabel(range, language)}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <div data-testid="station-work" data-changed-range-count={state.changedRanges.length}>
        {props.children}
      </div>

      <aside>
        <section aria-label={t('station.notesTitle')}>
          <h2>{t('station.notesTitle')}</h2>
          {sortedNotes.length === 0 ? (
            <p>{t('station.note.empty')}</p>
          ) : (
            <ol data-testid="notes-list">
              {sortedNotes.map((note) => (
                <li
                  key={note.id}
                  data-testid="station-note"
                  data-resolved={isNoteResolved(note)}
                  style={isNoteResolved(note) ? { opacity: 0.65 } : undefined}
                >
                  <p>{note.text}</p>
                  <p>
                    {t('station.note.author', { name: displayName(note.authorId) })}
                    {' · '}
                    {t(noteScopeMessageKey(note.scope))}
                    {note.scope === 'range' &&
                    note.startFrame !== undefined &&
                    note.endFrame !== undefined
                      ? ` ${frameRangeLabel({ start: note.startFrame, end: note.endFrame }, language)}`
                      : note.scope === 'frame' && note.startFrame !== undefined
                        ? ` ${framePositionLabel({ frame: note.startFrame }, language) ?? ''}`
                        : note.ref !== undefined
                          ? ` ${note.ref}`
                          : ''}
                    {note.topic !== undefined ? ` · ${t(noteTopicMessageKey(note.topic))}` : ''}
                    {' · '}
                    {isNoteResolved(note) ? t('station.note.resolved') : t('station.note.open')}
                  </p>
                </li>
              ))}
            </ol>
          )}
          <form
            onSubmit={(event) => {
              event.preventDefault();
              const noteInput = stationNoteInputFromText(noteText);
              if (noteInput === undefined) {
                return;
              }
              setBusy(true);
              void addStationNote(api, state.stationId, noteInput, dispatch)
                .then((succeeded) => {
                  if (succeeded) {
                    setNoteText('');
                  }
                })
                .catch(dispatchGenericFailure)
                .finally(() => {
                  setBusy(false);
                });
            }}
          >
            <label>
              {t('station.note.textLabel')}{' '}
              <input
                ref={noteInputRef}
                data-testid="note-text"
                value={noteText}
                onChange={(event) => {
                  setNoteText(event.target.value);
                }}
              />
            </label>
            <button type="submit" data-testid="note-add" disabled={busy || noteText.trim() === ''}>
              {t('station.note.add')}
            </button>
          </form>
        </section>

        {sortedFindings.length > 0 ? (
          <section aria-label={t('station.findingsTitle')}>
            <h2>{t('station.findingsTitle')}</h2>
            <ul>
              {sortedFindings.map((finding) => {
                const seekFrame = seekFrameForFinding(finding);
                const positionLabel = framePositionLabel(finding, language);
                const label = `${finding.code}: ${finding.message}${positionLabel === undefined ? '' : ` (${positionLabel})`}`;
                return (
                  <li key={`${finding.code}-${finding.message}`}>
                    {seekFrame !== undefined && onSeekFrame !== undefined ? (
                      <button
                        type="button"
                        data-testid="finding-seek"
                        onClick={() => {
                          onSeekFrame(seekFrame);
                        }}
                      >
                        {label}
                      </button>
                    ) : (
                      <span>{label}</span>
                    )}
                    {finding.hint !== undefined ? <span> {finding.hint}</span> : null}
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}

        {sortedProblems.length > 0 ? (
          <section aria-label={t('station.judgeTitle')}>
            <h2>{t('station.judgeTitle')}</h2>
            <ul>
              {sortedProblems.map((problem) => {
                const seekFrame = seekFrameForJudgeProblem(problem);
                const positionLabel = framePositionLabel(problem, language);
                const label = `${problem.message}${positionLabel === undefined ? '' : ` (${positionLabel})`}`;
                return (
                  <li key={problem.message}>
                    {seekFrame !== undefined && onSeekFrame !== undefined ? (
                      <button
                        type="button"
                        data-testid="judge-seek"
                        onClick={() => {
                          onSeekFrame(seekFrame);
                        }}
                      >
                        {label}
                      </button>
                    ) : (
                      <span>{label}</span>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}

        <section aria-label={t('station.approve')}>
          <button
            type="button"
            data-testid="station-approve"
            disabled={busy || !canApproveStation(state)}
            onClick={() => {
              void onApprove();
            }}
          >
            {confirmingFinal
              ? t('station.approveFinalConfirm')
              : isFinal
                ? t('station.approveFinal')
                : t('station.approve')}
          </button>
          {isFinal ? <p>{t('station.approveFinalHint')}</p> : null}
          {confirmingFinal ? (
            <button
              type="button"
              onClick={() => {
                setConfirmingFinal(false);
              }}
            >
              {t('station.cancel')}
            </button>
          ) : null}

          <button
            type="button"
            data-testid="station-request-changes"
            disabled={busy || !canRequestChangesStation(state)}
            onClick={onRequestChanges}
          >
            {t('station.requestChanges')}
          </button>

          <label>
            {t('station.redoReasonLabel')}{' '}
            <input
              data-testid="redo-reason"
              aria-describedby="station-redo-reason-hint"
              value={redoReason}
              onChange={(event) => {
                setRedoReason(event.target.value);
              }}
            />
          </label>
          <p id="station-redo-reason-hint">{t('station.redoReasonRequired')}</p>
          <button
            type="button"
            data-testid="station-redo"
            disabled={busy || !canRedoStation(state) || !redoCheck.ok}
            onClick={() => {
              setBusy(true);
              void redoStation(api, state.stationId, redoReason, dispatch)
                .then((succeeded) => {
                  if (succeeded) {
                    setRedoReason('');
                  }
                })
                .catch(dispatchGenericFailure)
                .finally(() => {
                  setBusy(false);
                });
            }}
          >
            {t('station.redo')}
          </button>

          {state.stationState === 'approved' &&
          (props.hasNextStation === true || onNextStation !== undefined) ? (
            <button
              type="button"
              data-testid="station-next"
              onClick={() => {
                onNextStation?.();
              }}
            >
              {t('station.next')}
            </button>
          ) : null}

          <p data-testid="station-shortcuts">{t('station.shortcutsHint')}</p>
        </section>
      </aside>
    </section>
  );
}
