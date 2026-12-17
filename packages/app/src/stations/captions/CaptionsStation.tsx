import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';

import { ApiError } from '../../api/client.js';
import { CLIENT_FAILURE_CODE, displayFindings } from '../../api/findings.js';
import type { DisplayFinding } from '../../api/findings.js';
import { formatNumber, translate } from '../../i18n/messages.js';
import type { AppLanguage } from '../../i18n/messages.js';
import { Player } from '../../player/Player.js';
import type { EditRate } from '../../player/types.js';
import type { CaptionsApi } from './api.js';
import {
  captionAtFrame,
  captionBidiRuns,
  editCaptionText,
  lintCaptionText,
  mergeCaptionChunks,
  normalizeCaptionChunks,
  setCaptionStyle,
  splitCaptionChunk,
} from './captions.js';
import type { CaptionEditOutcome } from './captions.js';
import { captionKindMessageKey, translateCaptions } from './messages.js';
import type { CaptionMessageKey } from './messages.js';
import { DEFAULT_CAPTION_HIGHLIGHT_TONES } from './types.js';
import type {
  CaptionChunkView,
  CaptionDirectChange,
  CaptionHighlightView,
  CaptionJobEntry,
  StationFrameRange,
} from './types.js';

/**
 * The captions station (task P10.07, F-114): the editable caption
 * list beside the proxy player. Inline text and highlight edits,
 * chunk splits and merges and style picks go out as direct changes
 * (factory section 3.1); only the changed caption range re-renders,
 * and the job log names that range. Persian rules are checked as
 * you type, and the list renders corpus lines with isolated Latin
 * runs inside right-to-left text.
 *
 * The caller keys this component by station id and mounts it in the
 * station frame's work area. The player is controlled from here:
 * clicking a caption seeks it to the chunk start, and the chunk at
 * the playhead is marked active.
 */

/**
 * Props of {@link CaptionsStation}.
 */
export interface CaptionsStationProps {
  /** The captions station id direct changes post to. */
  stationId: string;
  /** The interface language. */
  language: AppLanguage;
  /** Caption chunks of the current draft, in any order. */
  chunks: readonly CaptionChunkView[];
  /** Caption style names the preset offers; the picker lists only these. */
  styles: readonly string[];
  /**
   * Whether em and en dashes are findings (`text.ban_dashes`, task
   * P14.08); defaults true so callers without a resolved preset keep
   * the strict constitution C8 default.
   */
  banDashes?: boolean | undefined;
  /** The captions API the direct changes call. */
  api: CaptionsApi;
  /** The edit's rational frame rate for the player. */
  rate: EditRate;
  /** Frames in the draft (end exclusive). */
  totalFrames: number;
  /** Proxy media URL for the player; omitted renders a plain surface. */
  src?: string | undefined;
  /** Controlled playhead frame; the station owns it when omitted. */
  currentFrame?: number;
  /** Highlight swatch names offered in the editor. */
  highlightTones?: readonly string[];
  /** Whether direct changes are offered (the station allows them). */
  canEdit?: boolean;
  /** Called when the playhead moves. */
  onFrameChange?: ((frame: number) => void) | undefined;
  /** Called with the re-rendered ranges after a direct change lands. */
  onChangedRanges?: ((ranges: StationFrameRange[]) => void) | undefined;
}

/**
 * The chunk a direct change names, for its job-log line (the first
 * chunk for a merge).
 *
 * @param change - The direct change that was applied.
 * @returns The named caption id.
 */
function captionIdOfChange(change: CaptionDirectChange): string {
  return change.kind === 'caption-merge' ? change.captionIds[0] : change.captionId;
}

/**
 * Renders one run's text with its highlight pieces marked. Plain
 * pieces stay plain; a highlight piece is a span carrying its tone,
 * so the list shows exactly what the block will colour. Highlight
 * pieces may overlap (a word highlighted inside a wider phrase):
 * each piece is clipped to the part the cursor has not passed, and
 * a piece already covered whole is skipped, so every character of
 * the run renders exactly once.
 *
 * @param run - The bidi run to render.
 * @returns The run's pieces in order.
 */
function renderRunPieces(run: ReturnType<typeof captionBidiRuns>[number]): ReactNode {
  const pieces: ReactNode[] = [];
  let cursor = run.start;
  for (const [pieceIndex, piece] of run.highlights.entries()) {
    const clippedStart = Math.max(piece.start, cursor);
    if (piece.end <= clippedStart) {
      continue;
    }
    if (clippedStart > cursor) {
      pieces.push(
        <span key={`plain-${String(pieceIndex)}`}>
          {run.text.slice(cursor - run.start, clippedStart - run.start)}
        </span>,
      );
    }
    pieces.push(
      <span
        key={`hl-${String(pieceIndex)}`}
        data-testid="caption-highlight"
        {...(piece.tone === undefined ? {} : { 'data-tone': piece.tone })}
        style={{ fontWeight: 700 }}
      >
        {run.text.slice(clippedStart - run.start, piece.end - run.start)}
      </span>,
    );
    cursor = piece.end;
  }
  if (cursor < run.end) {
    pieces.push(<span key="plain-tail">{run.text.slice(cursor - run.start)}</span>);
  }
  return pieces;
}

/**
 * The captions station component.
 *
 * @param props - Station, chunks, preset styles, API and player state.
 * @returns The player beside the editable caption list and job log.
 */
export function CaptionsStation(props: CaptionsStationProps) {
  const { api, language, onChangedRanges, onFrameChange, stationId, totalFrames } = props;
  const highlightTones = props.highlightTones ?? DEFAULT_CAPTION_HIGHLIGHT_TONES;
  const canEdit = props.canEdit ?? true;
  const banDashes = props.banDashes ?? true;
  const [chunks, setChunks] = useState<CaptionChunkView[]>(() =>
    normalizeCaptionChunks(props.chunks, totalFrames),
  );
  const [currentFrame, setCurrentFrame] = useState(props.currentFrame ?? 0);
  const [editingId, setEditingId] = useState<string | undefined>(undefined);
  const [draftText, setDraftText] = useState('');
  const [draftHighlights, setDraftHighlights] = useState<CaptionHighlightView[]>([]);
  const [highlightPhrase, setHighlightPhrase] = useState('');
  const [highlightTone, setHighlightTone] = useState(highlightTones[0] ?? 'brand');
  const [splitAtById, setSplitAtById] = useState<Readonly<Record<string, number>>>({});
  const [splitErrorId, setSplitErrorId] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [actionFindings, setActionFindings] = useState<DisplayFinding[]>([]);
  const [jobLog, setJobLog] = useState<CaptionJobEntry[]>([]);

  const t = (key: CaptionMessageKey, slots?: Readonly<Record<string, string>>): string =>
    translateCaptions(language, key, slots);

  // Caller-owned props replace the chunk list when a new draft
  // loads; the station keyed by station id remounts per station.
  useEffect(() => {
    setChunks(normalizeCaptionChunks(props.chunks, totalFrames));
  }, [props.chunks, totalFrames]);
  useEffect(() => {
    if (props.currentFrame !== undefined) {
      setCurrentFrame(props.currentFrame);
    }
  }, [props.currentFrame]);

  /**
   * Moves the player to a frame and tells the caller.
   *
   * @param frame - The frame to show.
   */
  function seek(frame: number): void {
    setCurrentFrame(frame);
    onFrameChange?.(frame);
  }

  /**
   * Sends one computed direct change, applies the server's chunk
   * list when it sends one (else the local outcome), logs the
   * re-rendered ranges, and reports the ranges the caller shows.
   * A refusal shows its findings; nothing is half-applied locally.
   *
   * @param outcome - The pure operation's outcome for this change.
   * @returns True when the change landed.
   */
  async function applyOutcome(outcome: CaptionEditOutcome): Promise<boolean> {
    setBusy(true);
    setActionFindings([]);
    try {
      const result = await api.applyDirectChange(stationId, outcome.change);
      const ranges = result.changedRanges.length > 0 ? result.changedRanges : outcome.changedRanges;
      setChunks(normalizeCaptionChunks(result.chunks ?? outcome.chunks, totalFrames));
      const entries: CaptionJobEntry[] = ranges.map((range) => ({
        kind: outcome.change.kind,
        captionId: captionIdOfChange(outcome.change),
        ...(result.jobId === undefined ? {} : { jobId: result.jobId }),
        range,
      }));
      setJobLog((previous) => [...previous, ...entries]);
      onChangedRanges?.(ranges);
      return true;
    } catch (caught) {
      if (caught instanceof ApiError) {
        setActionFindings(displayFindings(caught.findings, language));
      } else {
        setActionFindings([
          {
            code: CLIENT_FAILURE_CODE,
            message: translate(language, 'error.requestFailed.message'),
            hint: translate(language, 'error.requestFailed.hint'),
          },
        ]);
      }
      return false;
    } finally {
      setBusy(false);
    }
  }

  /**
   * Opens the inline editor for one chunk with its text and
   * highlights copied into the draft.
   *
   * @param chunk - The chunk to edit.
   */
  function startEdit(chunk: CaptionChunkView): void {
    setEditingId(chunk.id);
    setDraftText(chunk.text);
    setDraftHighlights(chunk.highlights.map((highlight) => ({ ...highlight })));
    setHighlightPhrase('');
    setSplitErrorId(undefined);
  }

  /**
   * Saves the draft as one caption-text direct change carrying its
   * highlights. Lint errors block the save; warnings advise only.
   */
  function onSaveEdit(): void {
    if (editingId === undefined) {
      return;
    }
    const outcome = editCaptionText(chunks, editingId, draftText, draftHighlights);
    if (outcome === undefined) {
      return;
    }
    void applyOutcome(outcome).then((succeeded) => {
      if (succeeded) {
        setEditingId(undefined);
      }
    });
  }

  /**
   * Adds the typed phrase as a highlight of the draft when it
   * occurs in the draft text.
   */
  function onAddHighlight(): void {
    if (highlightPhrase !== '' && draftText.includes(highlightPhrase)) {
      setDraftHighlights((previous) => [
        ...previous,
        { text: highlightPhrase, tone: highlightTone },
      ]);
      setHighlightPhrase('');
    }
  }

  /**
   * Splits one chunk after the word its split field names.
   *
   * @param chunk - The chunk to split.
   */
  function onSplit(chunk: CaptionChunkView): void {
    const words = chunk.text
      .trim()
      .split(/\s+/u)
      .filter((word) => word !== '');
    const atWordIndex = splitAtById[chunk.id] ?? Math.ceil(words.length / 2);
    const outcome = splitCaptionChunk(chunks, chunk.id, atWordIndex);
    if (outcome === undefined) {
      setSplitErrorId(chunk.id);
      return;
    }
    setSplitErrorId(undefined);
    void applyOutcome(outcome);
  }

  /**
   * Merges one chunk with the next chunk of its segment.
   *
   * @param chunk - The earlier chunk.
   * @param nextChunk - The chunk right after it.
   */
  function onMergeWithNext(chunk: CaptionChunkView, nextChunk: CaptionChunkView): void {
    const outcome = mergeCaptionChunks(chunks, chunk.id, nextChunk.id);
    if (outcome !== undefined) {
      void applyOutcome(outcome);
    }
  }

  /**
   * Applies a style pick when the preset offers that style.
   *
   * @param chunk - The chunk being restyled.
   * @param style - The picked style name.
   */
  function onStyleChange(chunk: CaptionChunkView, style: string): void {
    const outcome = setCaptionStyle(chunks, chunk.id, style, props.styles);
    if (outcome !== undefined) {
      void applyOutcome(outcome);
    }
  }

  /**
   * The frame range label of one range in the interface language.
   *
   * @param range - The range to label.
   * @returns The label.
   */
  function rangeLabel(range: StationFrameRange): string {
    return t('captions.frameRange', {
      start: formatNumber(range.start, language),
      end: formatNumber(range.end, language),
    });
  }

  const draftLint =
    editingId === undefined
      ? []
      : lintCaptionText(draftText, draftHighlights, language, { banDashes });
  const draftHasError = draftLint.some((finding) => finding.severity === 'error');
  const activeId = captionAtFrame(chunks, currentFrame)?.id;

  return (
    <section data-testid="captions-station" aria-label={t('captions.title')}>
      <h3>{t('captions.title')}</h3>
      {actionFindings.length > 0 ? (
        <div role="alert" data-testid="captions-action-error">
          <h4>{t('captions.actionFailedTitle')}</h4>
          {actionFindings.map((finding) => (
            <p key={`${finding.code}-${finding.message}`}>
              <strong>{finding.code}:</strong> {finding.message} {finding.hint}
            </p>
          ))}
        </div>
      ) : null}

      <div style={{ display: 'flex', gap: '16px', alignItems: 'flex-start', flexWrap: 'wrap' }}>
        <Player
          rate={props.rate}
          totalFrames={totalFrames}
          language={language}
          {...(props.src === undefined ? {} : { src: props.src })}
          currentFrame={currentFrame}
          onFrameChange={seek}
        />

        {chunks.length === 0 ? (
          <p>{t('captions.empty')}</p>
        ) : (
          <ol data-testid="caption-list" style={{ flex: '1 1 260px' }}>
            {chunks.map((chunk, chunkIndex) => {
              const nextChunk = chunks[chunkIndex + 1];
              const isActive = chunk.id === activeId;
              const isEditing = editingId === chunk.id;
              const words = chunk.text
                .trim()
                .split(/\s+/u)
                .filter((word) => word !== '');
              const splitAt = splitAtById[chunk.id] ?? Math.ceil(words.length / 2);
              const runs = captionBidiRuns(chunk.text, chunk.highlights);
              return (
                <li
                  key={chunk.id}
                  data-testid="caption-row"
                  data-caption-id={chunk.id}
                  data-active={isActive}
                  style={isActive ? { outline: '2px solid currentColor' } : undefined}
                >
                  <button
                    type="button"
                    data-testid="caption-seek"
                    aria-label={t('captions.seek', {
                      frame: formatNumber(chunk.startFrame, language),
                    })}
                    onClick={() => {
                      seek(chunk.startFrame);
                    }}
                  >
                    {rangeLabel({ start: chunk.startFrame, end: chunk.endFrame })}
                  </button>

                  {isEditing ? (
                    <div>
                      <label>
                        {t('captions.textLabel')}{' '}
                        <textarea
                          data-testid="caption-edit-text"
                          value={draftText}
                          onChange={(event) => {
                            setDraftText(event.target.value);
                          }}
                        />
                      </label>
                      <div>
                        <span>{t('captions.highlights')}:</span>{' '}
                        {draftHighlights.map((highlight, highlightIndex) => (
                          <span key={`${highlight.text}-${String(highlightIndex)}`}>
                            <span
                              data-testid="caption-draft-highlight"
                              {...(highlight.tone === undefined
                                ? {}
                                : { 'data-tone': highlight.tone })}
                            >
                              {highlight.text}
                            </span>{' '}
                            <button
                              type="button"
                              data-testid="caption-highlight-remove"
                              aria-label={t('captions.removeHighlight', { text: highlight.text })}
                              onClick={() => {
                                setDraftHighlights((previous) =>
                                  previous.filter((_, index) => index !== highlightIndex),
                                );
                              }}
                            >
                              ×
                            </button>{' '}
                          </span>
                        ))}
                      </div>
                      <label>
                        {t('captions.highlightPhrase')}{' '}
                        <input
                          data-testid="caption-highlight-phrase"
                          value={highlightPhrase}
                          onChange={(event) => {
                            setHighlightPhrase(event.target.value);
                          }}
                        />
                      </label>
                      <label>
                        {t('captions.highlightTone')}{' '}
                        <select
                          data-testid="caption-highlight-tone"
                          value={highlightTone}
                          onChange={(event) => {
                            setHighlightTone(event.target.value);
                          }}
                        >
                          {highlightTones.map((tone) => (
                            <option key={tone} value={tone}>
                              {tone}
                            </option>
                          ))}
                        </select>
                      </label>
                      <button
                        type="button"
                        data-testid="caption-highlight-add"
                        disabled={highlightPhrase === '' || !draftText.includes(highlightPhrase)}
                        onClick={onAddHighlight}
                      >
                        {t('captions.addHighlight')}
                      </button>
                      {draftLint.length > 0 ? (
                        <ul data-testid="caption-lint" role="alert">
                          {draftLint.map((finding, findingIndex) => (
                            <li
                              key={`${finding.code}-${String(findingIndex)}`}
                              data-severity={finding.severity}
                            >
                              <strong>{finding.code}:</strong> {finding.message} {finding.hint}
                            </li>
                          ))}
                        </ul>
                      ) : null}
                      <div>
                        <button
                          type="button"
                          data-testid="caption-save"
                          disabled={busy || draftHasError || draftText.trim() === ''}
                          onClick={onSaveEdit}
                        >
                          {busy ? t('captions.saving') : t('captions.save')}
                        </button>
                        <button
                          type="button"
                          data-testid="caption-cancel-edit"
                          disabled={busy}
                          onClick={() => {
                            setEditingId(undefined);
                          }}
                        >
                          {t('captions.cancel')}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <span data-testid="caption-text" dir="rtl">
                      {runs.map((run, runIndex) =>
                        run.dir === 'ltr' ? (
                          <bdi key={`run-${String(runIndex)}`} dir="ltr">
                            {renderRunPieces(run)}
                          </bdi>
                        ) : (
                          <span key={`run-${String(runIndex)}`}>{renderRunPieces(run)}</span>
                        ),
                      )}
                    </span>
                  )}

                  {props.styles.length > 0 ? (
                    <label>
                      {t('captions.style')}{' '}
                      <select
                        data-testid="caption-style"
                        data-caption-id={chunk.id}
                        value={chunk.style ?? props.styles[0]}
                        disabled={!canEdit || busy}
                        onChange={(event) => {
                          onStyleChange(chunk, event.target.value);
                        }}
                      >
                        {props.styles.map((style) => (
                          <option key={style} value={style}>
                            {style}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : null}

                  {!isEditing ? (
                    <span>
                      <button
                        type="button"
                        data-testid="caption-edit"
                        disabled={!canEdit || busy}
                        onClick={() => {
                          startEdit(chunk);
                        }}
                      >
                        {t('captions.edit')}
                      </button>
                      {words.length >= 2 ? (
                        <>
                          <label>
                            {t('captions.splitAfterWord')}{' '}
                            <input
                              type="number"
                              min="1"
                              max={String(words.length - 1)}
                              data-testid="caption-split-at"
                              data-caption-id={chunk.id}
                              value={splitAt}
                              disabled={!canEdit || busy}
                              onChange={(event) => {
                                setSplitAtById((previous) => ({
                                  ...previous,
                                  [chunk.id]: Number(event.target.value),
                                }));
                              }}
                            />
                          </label>
                          <button
                            type="button"
                            data-testid="caption-split"
                            disabled={!canEdit || busy}
                            onClick={() => {
                              onSplit(chunk);
                            }}
                          >
                            {t('captions.split')}
                          </button>
                          {splitErrorId === chunk.id ? (
                            <span role="alert" data-testid="caption-split-error">
                              {t('captions.splitInvalid')}
                            </span>
                          ) : null}
                        </>
                      ) : null}
                      {nextChunk !== undefined && nextChunk.segmentId === chunk.segmentId ? (
                        <button
                          type="button"
                          data-testid="caption-merge"
                          disabled={!canEdit || busy}
                          onClick={() => {
                            onMergeWithNext(chunk, nextChunk);
                          }}
                        >
                          {t('captions.mergeWithNext')}
                        </button>
                      ) : null}
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ol>
        )}
      </div>

      {jobLog.length > 0 ? (
        <section aria-label={t('captions.jobLogTitle')}>
          <h4>{t('captions.jobLogTitle')}</h4>
          <ul data-testid="caption-job-log">
            {jobLog.map((entry, entryIndex) => (
              <li
                key={`${entry.kind}-${entry.captionId}-${String(entry.range.start)}-${String(entryIndex)}`}
                data-testid="caption-job-entry"
                data-kind={entry.kind}
                data-caption-id={entry.captionId}
                data-range-start={entry.range.start}
                data-range-end={entry.range.end}
                {...(entry.jobId === undefined ? {} : { 'data-job-id': entry.jobId })}
              >
                {t('captions.jobEntry', {
                  kind: t(captionKindMessageKey(entry.kind)),
                  caption: entry.captionId,
                  range: rangeLabel(entry.range),
                })}
                {entry.jobId === undefined
                  ? ''
                  : ` · ${t('captions.jobId', { jobId: entry.jobId })}`}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </section>
  );
}
